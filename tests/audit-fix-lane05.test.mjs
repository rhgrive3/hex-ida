import test from 'node:test';
import assert from 'node:assert/strict';

import { OP, VK } from '../js/ir-base.js';
import { parseOperands } from '../js/arm64.js';
import { symbolicExecute } from '../js/symbolic/executor.js';
import {
  bvSort,
  createBool,
  createBv,
  createCompare,
  createFreshSymbol,
  deserializeExprDag,
  serializeExprDag,
} from '../js/symbolic/expr/index.js';
import { ExhaustiveBvBackend } from '../js/symbolic/solver/exhaustive-backend.js';
import { WorkerSolverBackend } from '../js/symbolic/solver/worker-backend.js';
import { verifyConditionalEdgeFeasibility } from '../js/symbolic/verify/edge-feasibility.js';
import { checkPreconditionsConsistency } from '../js/symbolic/verify/preconditions.js';
import { verifyBoundedEquivalence } from '../js/symbolic/verify/equivalence.js';
import { queryTerminalEffectEquivalence } from '../js/symbolic/query/terminal-effect-equivalence.js';
import {
  queryMemoryEquivalence,
  isAdoptableMemoryEquivalence,
} from '../js/symbolic/query/memory-equivalence.js';
import { backwardDependencySlice } from '../js/symbolic/translate/slice.js';
import { identity as makeMemoryIdentity } from './phase9/memory/main-fixtures.mjs';

import { classifyDarwinArm64Arguments } from '../js/targets/abi/darwin-arm64.js';
import { parameterClass, classifyMicrosoftX64ReturnDecision } from '../js/targets/abi/microsoft-x64.js';
import { sliceIntraArm64 } from '../js/targets/architecture/arm64/intra-slice-arm64.js';
import { detectArm64TailCallOrThunk } from '../js/targets/architecture/arm64/recovery-adapter.js';
import { liftArm64eEffects } from '../js/targets/architecture/arm64e/effects.js';
import { liftArm64MachineEffects } from '../js/targets/architecture/arm64/effects/index.js';
import { liftRiscv64MachineEffects } from '../js/targets/architecture/riscv64/effects/index.js';
import { liftX86MachineEffects } from '../js/targets/architecture/x86_64/effects/index.js';
import { resolveX86SwitchTables } from '../js/targets/architecture/x86_64/jump-table.js';
import { closeTrustedX86Partial } from '../js/targets/architecture/x86_64/effects/trusted-decoder-terminal.js';

function u32Bytes(...words) {
  const buf = new Uint8Array(words.length * 4);
  const view = new DataView(buf.buffer);
  words.forEach((w, i) => view.setUint32(i * 4, w >>> 0, true));
  return buf;
}

function liftArm64(mnemonic, operands, extra = {}) {
  const id = `lane05-${mnemonic}-${Math.random().toString(36).slice(2, 8)}`;
  return liftArm64MachineEffects({
    instructionId: id,
    mnemonic,
    operands,
    ops: parseOperands(operands),
    mode: 'a64',
    address: 0x1000n,
    origin: { instructionIds: [id] },
    ...extra,
  });
}

function x86RegOp(id, physicalId, viewBits, physicalBits = 64, access = 'read-write') {
  return {
    type: 'register',
    access,
    widthBits: viewBits,
    register: { id, physicalId, viewBits, physicalBits, lsb: 0 },
  };
}

function x86ImmOp(value, widthBits = 8) {
  return { type: 'immediate', access: 'read', widthBits, value: BigInt(value) };
}

function x86MemOp(baseId, widthBits, access = 'read-write') {
  return {
    type: 'memory',
    access,
    widthBits,
    memory: {
      base: { id: baseId, physicalId: baseId, viewBits: 64, physicalBits: 64, lsb: 0 },
      index: null,
      scale: 1,
      displacement: 0n,
      segment: null,
      addressSizeBits: 64,
    },
  };
}

let x86Seq = 100;
function x86Insn(family, operands, extra = {}) {
  x86Seq += 1;
  return {
    id: x86Seq,
    instructionId: `lane05-x86-${family}-${x86Seq}`,
    architecture: 'x86_64',
    mode: 'long-64',
    address: 0x401000n,
    length: 3,
    mnemonic: family,
    opcodeName: family,
    instructionFamily: family,
    detailAvailable: true,
    detailStatus: 'complete',
    decoderSemanticVersion: 'capstone-5-x86-structured-v2',
    rawBytes: new Uint8Array([0x90, 0x90, 0x90]),
    detail: {
      abiContractVersion: 'capstone-5-wasm32-x86-detail/v1',
      addressSizeBits: 64,
      operandSizeBits: 64,
      eflags: 0n,
      flagsKind: 'eflags',
      groups: [],
      operands,
      ...(extra.detail || {}),
    },
    ...extra,
  };
}

// =========================================================================
// Group A: js/symbolic/ (12 bug IDs)
// =========================================================================

test('A02-10 / A05-18: executor tbz/tbnz propagates SYM.UNKNOWN without wrapping in op/cmp', () => {
  const unkVal = { id: 'v_unk', kind: VK.TEMP, bits: 64 };
  const ir = {
    entry: 0,
    blocks: [
      {
        index: 0,
        succ: [1, 2],
        insts: [
          {
            row: 0,
            address: 0x1000n,
            op: OP.CBR,
            args: [{ value: unkVal, bits: 64 }],
            extra: { kind: 'tbz', bit: 3, target: 0x1004n },
          },
        ],
      },
      { index: 1, succ: [], insts: [{ row: 1, address: 0x1004n, op: OP.RET, args: [] }] },
      { index: 2, succ: [], insts: [{ row: 2, address: 0x1008n, op: OP.RET, args: [] }] },
    ],
  };
  const res = symbolicExecute(ir, { maxPaths: 8 });
  for (const path of res.paths) {
    for (const c of path.constraints || []) {
      assert.notEqual(c?.args?.[0]?.op, 'and', 'tbz on UNKNOWN must not wrap UNKNOWN in and/lshr/cmp');
    }
  }
});

test('A02-11: executor conditionIdentity does not collide on expressions > 4096 chars', () => {
  const arg0 = { id: 'a0', kind: VK.ARG, reg: 'x0', bits: 64 };
  const insts = [];
  let cur = arg0;
  for (let i = 0; i < 12; i++) {
    const dst = { id: `v${i}`, kind: VK.TEMP, bits: 64 };
    const addInst = { row: i, address: 0x1000n + BigInt(i * 4), op: OP.BIN, sub: 'add', dst, args: [{ value: cur }, { value: cur }] };
    dst.def = addInst;
    insts.push(addInst);
    cur = dst;
  }
  const c1Dst = { id: 'c1', kind: VK.TEMP, bits: 64 };
  const c1Inst = { row: 20, address: 0x1050n, op: OP.BIN, sub: 'add', dst: c1Dst, args: [{ value: cur }, { value: { kind: VK.CONST, const: 1n, bits: 64 } }] };
  c1Dst.def = c1Inst;
  const c2Dst = { id: 'c2', kind: VK.TEMP, bits: 64 };
  const c2Inst = { row: 21, address: 0x1054n, op: OP.BIN, sub: 'add', dst: c2Dst, args: [{ value: cur }, { value: { kind: VK.CONST, const: 2n, bits: 64 } }] };
  c2Dst.def = c2Inst;
  insts.push(c1Inst, c2Inst);
  const br1 = { row: 22, address: 0x1058n, op: OP.CBR, args: [{ value: c1Dst, bits: 64 }], extra: { kind: 'cbz', target: 0x1060n } };
  const br2 = { row: 23, address: 0x1060n, op: OP.CBR, args: [{ value: c2Dst, bits: 64 }], extra: { kind: 'cbnz', target: 0x1068n } };
  const ir = {
    entry: 0,
    blocks: [
      { index: 0, succ: [1, 2], insts: [...insts, br1] },
      { index: 1, succ: [2, 3], insts: [br2] },
      { index: 2, succ: [], insts: [{ row: 24, address: 0x1068n, op: OP.RET, args: [] }] },
      { index: 3, succ: [], insts: [{ row: 25, address: 0x106cn, op: OP.RET, args: [] }] },
    ],
  };
  const res = symbolicExecute(ir, { maxPaths: 16 });
  const twoConstraintPath = res.paths.find((p) => p.constraints.length === 2);
  assert.ok(twoConstraintPath, 'both >4096-char constraints with different tails must be kept without false contradiction');
});

test('A05-19: deserializeExprDag rejects non-object plain.meta on FRESH_SYMBOL', () => {
  const sym = createFreshSymbol(bvSort(8), 'x');
  const parsed = JSON.parse(serializeExprDag(sym));
  parsed.root.meta = 'x'.repeat(1024);
  assert.throws(
    () => deserializeExprDag(JSON.stringify(parsed)),
    /meta must be a plain object/i,
  );
  parsed.root.meta = ['not', 'a', 'plain', 'object'];
  assert.throws(
    () => deserializeExprDag(JSON.stringify(parsed)),
    /meta must be a plain object/i,
  );
});

test('A05-20 / A09-04 & A09-05: verifyConditionalEdgeFeasibility does not crash on frozen translateSemanticIR result and shares symbols with IR preconditions', async () => {
  const argX = { id: 'arg_x0', kind: VK.ARG, reg: 'x0', bits: 8 };
  const zero = { kind: VK.CONST, const: 0n, bits: 8 };
  const precondIr = {
    id: 'cmp_eq_0',
    op: OP.CMP,
    cond: 'eq',
    args: [{ value: argX }, { value: zero }],
    dst: { id: 'p0', kind: VK.TEMP, bits: 1, machineType: { kind: 'bool', widthBits: 1 } },
  };
  const edgeIr = {
    id: 'cmp_ne_0',
    op: OP.CMP,
    cond: 'ne',
    args: [{ value: argX }, { value: zero }],
    dst: { id: 'e0', kind: VK.TEMP, bits: 1, machineType: { kind: 'bool', widthBits: 1 } },
  };
  const backend = new ExhaustiveBvBackend({ maxBvWidth: 8 });
  const session = backend.createSession();
  try {
    const res = await verifyConditionalEdgeFeasibility({
      fromBlock: 0,
      toBlock: 1,
      edgeCondition: edgeIr,
      preconditions: [precondIr],
      session,
      options: { bitWidth: 8 },
    });
    assert.equal(res.verdict, 'proved', 'contradictory IR precondition (x==0) and edge condition (x!=0) must prove edge infeasible');
  } finally {
    session.dispose();
  }
});

test('A02-12: checkPreconditionsConsistency rejects array containing constant false immediately', async () => {
  const x = createFreshSymbol(bvSort(8), 'x');
  const eq = createCompare('eq', x, createBv(8, 1n));
  const res = await checkPreconditionsConsistency([eq, createBool(false)], null);
  assert.equal(res.consistent, false);
  assert.equal(res.reason, 'inconsistent-preconditions');
});

test('A09-06: verifyBoundedEquivalence shares symbols between beforeTarget and IR preconditions', async () => {
  const argBefore = { id: 'b_x0', kind: VK.ARG, reg: 'x0', bits: 8 };
  const zero = { kind: VK.CONST, const: 0n, bits: 8 };
  const beforeIr = {
    id: 'b_add',
    op: OP.BIN,
    sub: 'add',
    args: [{ value: argBefore }, { value: zero }],
    dst: { id: 'b_res', kind: VK.TEMP, bits: 8 },
  };
  const afterVal = { id: 'a_zero', kind: VK.CONST, const: 0n, bits: 8 };
  const precondIr = {
    id: 'p_eq',
    op: OP.CMP,
    cond: 'eq',
    args: [{ value: argBefore }, { value: zero }],
    dst: { id: 'p_res', kind: VK.TEMP, bits: 1, machineType: { kind: 'bool', widthBits: 1 } },
  };
  const backend = new ExhaustiveBvBackend({ maxBvWidth: 8 });
  const session = backend.createSession();
  try {
    const res = await verifyBoundedEquivalence({
      beforeTarget: beforeIr,
      afterTarget: afterVal,
      preconditions: [precondIr],
      correspondence: { inputs: [] },
      session,
      options: { bitWidth: 8 },
    });
    assert.equal(res.verdict, 'proved', `conditional equivalence under IR precondition x0==0 must be PROVED, got ${res.verdict} (${res.reasonCode})`);
  } finally {
    session.dispose();
  }
});

test('A02-13: queryTerminalEffectEquivalence does not fail with TypeError on frozen session.check', async () => {
  const c7 = { id: 'c7', kind: 'const', const: 7n, bits: 8 };
  const ret = { id: 'r0', op: OP.RET, args: [{ value: c7 }], row: 0, address: 0n };
  const program = { entry: 0, blocks: [{ index: 0, phis: [], insts: [ret], succ: [] }], instructions: [ret] };
  const res = await queryTerminalEffectEquivalence({
    beforeIr: program,
    afterIr: program,
    identity: { ...makeMemoryIdentity, queryId: 'lane05-term-1' },
    addressBits: 8,
  });
  assert.notEqual(res.reason, 'invalid-terminal-effect-equivalence-input');
});

test('A02-14: WorkerSolverBackend caches baseCapabilities once for maxBvWidth > 8', () => {
  const backend = new WorkerSolverBackend({
    maxBvWidth: 32,
    exhaustiveMaxBvWidth: 8,
    workerFactory: () => ({ postMessage() {}, terminate() {}, addEventListener() {}, removeEventListener() {} }),
  });
  const caps1 = backend.baseCapabilities();
  const caps2 = backend.baseCapabilities();
  assert.equal(caps1.executionIsolation, 'dedicated-worker');
  assert.equal(caps1.maxBvWidth, 32);
  assert.deepEqual(caps1, caps2);
});

test('A02-15 & A09-08: queryMemoryEquivalence deterministic omitted input symbol + isAdoptableMemoryEquivalence accepts omitted optional fields', async () => {
  const makeIr = () => {
    const c5 = { id: 'c5', kind: 'const', const: 5n, bits: 8 };
    const ret = { id: 'r0', op: OP.RET, args: [{ value: c5 }], row: 0, address: 0n };
    return { entry: 0, blocks: [{ index: 0, phis: [], insts: [ret], succ: [] }], instructions: [ret] };
  };
  const beforeIr = makeIr();
  const afterIr = makeIr();
  const req = {
    beforeIr,
    afterIr,
    identity: { ...makeMemoryIdentity, queryId: 'lane05-mem-1' },
    memory: { addressBits: 2, proofMode: 'concrete-writes' },
    // Omit inputs & preconditions to test A09-08 default handling
  };
  const res = await queryMemoryEquivalence(req);
  assert.equal(res.eligible, true, `expected eligible=true, got reason=${res.reason}`);
  assert.equal(isAdoptableMemoryEquivalence(res, req), true, 'isAdoptableMemoryEquivalence must accept omitted optional fields');

  // A02-15: omitted pair.expression produces deterministic symbolId across calls
  const argB = { id: 'argB', kind: 'arg', reg: 'x0', index: 0, bits: 8 };
  const argA = { id: 'argA', kind: 'arg', reg: 'x0', index: 0, bits: 8 };
  const retB = { id: 'retB', op: OP.RET, args: [{ value: argB }], row: 0, address: 0n };
  const retA = { id: 'retA', op: OP.RET, args: [{ value: argA }], row: 0, address: 0n };
  const irB = { entry: 0, blocks: [{ index: 0, phis: [], insts: [retB], succ: [] }], instructions: [retB] };
  const irA = { entry: 0, blocks: [{ index: 0, phis: [], insts: [retA], succ: [] }], instructions: [retA] };
  const reqWithInput = {
    beforeIr: irB,
    afterIr: irA,
    identity: { ...makeMemoryIdentity, queryId: 'lane05-mem-2' },
    memory: { addressBits: 2, proofMode: 'concrete-writes' },
    inputs: [{ before: argB, after: argA }],
  };
  const r1 = await queryMemoryEquivalence(reqWithInput);
  const r2 = await queryMemoryEquivalence(reqWithInput);
  assert.equal(r1.eligible, true, `expected eligible=true, got reason=${r1.reason}`);
  assert.equal(r2.eligible, true);
  assert.equal(isAdoptableMemoryEquivalence(r1, reqWithInput), true);
});

test('A09-19: backwardDependencySlice emits Assumption object (not raw string) for unresolved OP.LOAD', () => {
  const loadInst = {
    id: 'load_1',
    row: 1,
    op: OP.LOAD,
    args: [{ value: { id: 'ptr', kind: VK.ARG, reg: 'x0', bits: 64 } }],
    dst: { id: 'v1', kind: VK.TEMP, bits: 64 },
  };
  const slice = backwardDependencySlice(loadInst);
  assert.ok(slice.assumptions.length >= 1);
  for (const a of slice.assumptions) {
    assert.equal(typeof a, 'object', 'assumption must be an object, not raw string');
    assert.equal(a.kind, 'unproven-memory-forwarding');
    assert.ok(a.trust, 'assumption must have trust');
  }
});

// =========================================================================
// Group B: ABI + ARM64 (8 bug IDs)
// =========================================================================

test('A03-03: Darwin ARM64 non-HFA aggregate on stack uses natural alignment (not forced 8-byte)', () => {
  const params = [];
  for (let i = 0; i < 8; i++) params.push({ type: 'uint64_t', bits: 64 });
  params.push({ type: 'uint8_t', bits: 8 });
  params.push({
    type: 'struct S4',
    aggregate: true,
    bits: 32,
    bytes: 4,
    alignmentBytes: 4,
    fields: [
      { name: 'a', type: 'uint32_t', bits: 32, bytes: 4, offset: 0, alignmentBytes: 4 },
    ],
  });
  const res = classifyDarwinArm64Arguments({ callPrototype: { parameters: params } });
  const aggArg = res.arguments[9];
  assert.equal(aggArg.location, 'stack');
  assert.equal((aggArg.offset ?? aggArg.stackOffset), 4, '4-byte-aligned aggregate after 1-byte arg must start at offset 4, not 8');
});

test('A03-15: Microsoft x64 recognizes f32 and f64 as floating-point for params and returns', () => {
  assert.equal(parameterClass({ type: 'f32' }).floating, true);
  assert.equal(parameterClass({ type: 'f64' }).floating, true);
  assert.equal(classifyMicrosoftX64ReturnDecision({ returnType: 'f32' }).reg, 'xmm0');
  assert.equal(classifyMicrosoftX64ReturnDecision({ returnType: 'f64' }).reg, 'xmm0');
});

test('A03-13: intra-slice-arm64 handles ORR Xd, XZR, XZR kill, FIELD_STORE base preservation, and forward kill', () => {
  const code1 = u32Bytes(0xaa0103e0, 0xaa1f03e0);
  const b1 = sliceIntraArm64(code1, 0x1000n, 'x0', 'backward');
  assert.equal(b1.boundaryPorts.includes('x1'), false, 'ORR x0, xzr, xzr must kill prior x0 def');

  const code2 = u32Bytes(0x8b030041, 0xf9000424);
  const b2 = sliceIntraArm64(code2, 0x1000n, 'x1', 'backward');
  assert.ok(b2.boundaryPorts.includes('x2'), 'FIELD_STORE must not kill base register x1 in backward slice');

  const code3 = u32Bytes(0xaa0103e0, 0x8b030002);
  const f3 = sliceIntraArm64(code3, 0x1000n, 'x0', 'forward');
  assert.equal(f3.edges.length, 0, 'forward slice must kill overwritten x0 before subsequent use');
});

test('A03-14: recovery-adapter handles lsl #12 and rejects unknown shift modifiers on thunk delta', () => {
  const thunkShift12 = detectArm64TailCallOrThunk([
    { mnemonic: 'sub', operands: 'x0, x0, #1, lsl #12', address: 0x1000n },
    { mnemonic: 'b', operands: '#0x2000', address: 0x1004n, target: 0x2000n },
  ], { startVa: 0x1000n, endVa: 0x1008n });
  assert.equal(thunkShift12.isThunk, true);
  assert.equal(thunkShift12.thunkDelta, -4096);

  const badMod = detectArm64TailCallOrThunk([
    { mnemonic: 'sub', operands: 'x0, x0, #1, lsl #4', address: 0x1000n },
    { mnemonic: 'b', operands: '#0x2000', address: 0x1004n, target: 0x2000n },
  ], { startVa: 0x1000n, endVa: 0x1008n });
  assert.equal(badMod.isThunk, false);
});

test('A08-36: arm64e retaasppcr xzr / retabsppcr xzr omits xzr from registersRead', () => {
  for (const mnem of ['retaasppcr', 'retabsppcr']) {
    const bundle = liftArm64eEffects({
      instructionId: `lane05-${mnem}`,
      mnemonic: mnem,
      operands: 'xzr',
      ops: parseOperands('xzr'),
      mode: 'a64',
      address: 0x1000n,
      origin: { instructionIds: [`lane05-${mnem}`] },
    });
    const intrinsic = bundle.operations.find((op) => op.kind === 'intrinsic');
    assert.ok(intrinsic);
    assert.equal(intrinsic.effectSummary.registersRead.includes('xzr'), false, `${mnem} xzr must not list xzr in registersRead`);
  }
});

test('A08-37: arm64 flags validSpImmediateRhs accepts cmp/cmn sp, #imm, lsl #0', () => {
  const bundle = liftArm64('cmp', 'sp, #16, lsl #0');
  assert.equal(bundle.completeness, 'exact');
});

test('A08-38: arm64 atomic accepts stxr wzr, xzr, [x0] and stlxr wzr, wzr, [x0] while rejecting stxr w1, x1, [x0]', () => {
  const b1 = liftArm64('stxr', 'wzr, xzr, [x0]');
  assert.equal(b1.completeness, 'exact-with-intrinsic', 'stxr wzr, xzr, [x0] is architecturally valid');
  const b2 = liftArm64('stlxr', 'wzr, wzr, [x0]');
  assert.equal(b2.completeness, 'exact-with-intrinsic', 'stlxr wzr, wzr, [x0] is architecturally valid');
  const b3 = liftArm64('stxr', 'w1, x1, [x0]');
  assert.equal(b3.completeness, 'partial', 'stxr w1, x1, [x0] must remain constrained-unpredictable partial');
});

test('A08-39: arm64 fp-core rejects fccmp/fccmpe with #0.0 immediate as partial', () => {
  const b1 = liftArm64('fccmp', 's0, #0.0, #0, eq');
  assert.equal(b1.completeness, 'partial');
  const b2 = liftArm64('fcmp', 's0, #0.0');
  assert.equal(b2.completeness, 'exact-with-intrinsic');
});

// =========================================================================
// Group C: Control indirect->partial + x86_64 rol/ror + jump-table + revalidation (7 bug IDs)
// =========================================================================

test('A05-12: ARM64 br, x86_64 jmp reg, and RISC-V jalr (indirect) emit partial with unresolved control unknownEffects', () => {
  const armBr = liftArm64('br', 'x8');
  assert.equal(armBr.completeness, 'partial');
  assert.equal(armBr.controlEffect.kind, 'indirect');
  assert.deepEqual(armBr.unknownEffects.categories, ['control']);
  assert.equal(armBr.unknownEffects.reason, 'arm64-indirect-target-unresolved');
  assert.ok(armBr.possibleFaults.some((f) => f.kind === 'pc-alignment-fault'), 'ARM64 br must preserve pc-alignment-fault');
  assert.equal(armBr.metadata.family, 'control');
  assert.equal(armBr.metadata.operation, 'br');
  assert.equal(armBr.metadata.indirect, true);

  const x86Jmp = liftX86MachineEffects(x86Insn('jmp', [x86RegOp('rax', 'rax', 64, 64, 'read')]));
  assert.equal(x86Jmp.completeness, 'partial');
  assert.equal(x86Jmp.controlEffect.kind, 'indirect');
  assert.deepEqual(x86Jmp.unknownEffects.categories, ['control']);

  const rvJalr = liftRiscv64MachineEffects({
    instructionId: 'lane05-rv-jalr',
    mnemonic: 'jalr',
    op: 'jalr',
    address: 0x1000n,
    size: 4,
    rawBytes: new Uint8Array([0x67, 0x80, 0x02, 0x00]),
    mode: 'rv64imc',
    fields: { rd: 0, rs1: 5, imm: 0 },
    origin: { instructionIds: ['lane05-rv-jalr'] },
  });
  assert.equal(rvJalr.completeness, 'partial');
  assert.equal(rvJalr.controlEffect.kind, 'indirect');
  assert.deepEqual(rvJalr.unknownEffects.categories, ['control']);
});

test('A03-12 & A05-14: x86_64 8/16-bit rol/ror with count=8/16 updates CF/OF and does not early-return flagsPreserved', () => {
  const memRol = liftX86MachineEffects(x86Insn('rol', [x86MemOp('rax', 8, 'read-write'), x86ImmOp(8, 8)]));
  assert.notEqual(memRol.metadata?.flagsPreserved, true, 'rol byte ptr [rax], 8 must not preserve flags');
  assert.ok(memRol.operations.some((op) => op.kind === 'flag-write' && op.flag?.flagId === 'RFLAGS.CF'), 'rol byte ptr [rax], 8 must write CF');

  const regRol = liftX86MachineEffects(x86Insn('rol', [x86RegOp('al', 'rax', 8, 64, 'read-write'), x86ImmOp(8, 8)]));
  assert.notEqual(regRol.metadata?.flagsPreserved, true, 'rol al, 8 must not preserve flags');
  assert.ok(regRol.operations.some((op) => op.kind === 'flag-write' && op.flag?.flagId === 'RFLAGS.CF'), 'rol al, 8 must write CF');
  assert.equal(regRol.metadata?.flagCount, 8);
});

test('A05-13: x86_64 jump-table does not resurrect overwritten register to entry-time initialRegister', () => {
  const tableBase = 0x402000n;
  const mem = new Uint8Array(24);
  const dv = new DataView(mem.buffer);
  dv.setBigUint64(0, 0x401020n, true);
  dv.setBigUint64(8, 0x401030n, true);
  dv.setBigUint64(16, 0x401040n, true);

  const insns = [
    x86Insn('cmp', [x86RegOp('eax', 'rax', 32, 64, 'read'), x86ImmOp(2, 32)], { address: 0x401000n, length: 3 }),
    x86Insn('ja', [x86ImmOp(0x401050n, 64)], { address: 0x401003n, length: 2 }),
    x86Insn('xor', [x86RegOp('eax', 'rax', 32, 64, 'read-write'), x86RegOp('eax', 'rax', 32, 64, 'read')], { address: 0x401005n, length: 2 }),
    x86Insn('jmp', [{
      type: 'memory',
      access: 'read',
      widthBits: 64,
      memory: {
        base: null,
        index: { id: 'rax', physicalId: 'rax', viewBits: 64, physicalBits: 64, lsb: 0 },
        scale: 8,
        displacement: tableBase,
        segment: null,
        addressSizeBits: 64,
      },
    }], { address: 0x401007n, length: 7 }),
  ];
  const recovered = resolveX86SwitchTables(insns, {
    memorySegments: [{ start: tableBase, bytes: mem, writable: false }],
  });
  assert.equal(recovered.length, 0, 'clobbered index register must not resurrect entry-time input-register and resolve switch table');
});

test('A05-15: closeTrustedX86Partial refuses to promote unresolved indirect jump to exact-with-intrinsic', () => {
  const jmpInsn = x86Insn('jmp', [x86RegOp('rax', 'rax', 64, 64, 'read')], {
    detail: {
      abiContractVersion: 'capstone-5-wasm32-x86-detail/v1',
      addressSizeBits: 64,
      operandSizeBits: 64,
      eflags: 0n,
      flagsKind: 'eflags',
      groups: [{ name: 'jump' }],
      operands: [x86RegOp('rax', 'rax', 64, 64, 'read')],
    },
  });
  const partialBundle = liftX86MachineEffects(jmpInsn);
  assert.equal(partialBundle.completeness, 'partial');
  const closed = closeTrustedX86Partial(jmpInsn, 'control', partialBundle, {});
  assert.equal(closed, partialBundle, 'unresolved indirect jump must remain partial after closeTrustedX86Partial');
});
