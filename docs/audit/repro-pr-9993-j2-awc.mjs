// #9993 ledger 417, 418, 419. Run with Node [optional checkout root].
// The production adapter consumes validated MachineEffectBundles, not mocked
// expressions. A one-bit induction below checks subtraction at all word widths.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const root = process.argv[2] ? pathToFileURL(process.argv[2] + '/') : new URL('../../', import.meta.url);
const load = (file) => import(new URL(file, root));
const { OP } = await load('js/architecture/compat/ir-core-arm64-aapcs64-v1.js');
const {
  createBitVectorValue: bv, createMachineEffectBundle, createRegisterValue: reg, createTemporaryValue,
} = await load('js/semantics/effects/index.js');
const { lowerMachineEffectsToLegacyV1: lower } = await load('js/semantics/compat/machine-effects-to-v1.js');
const temp = (id, bits = 32) => createTemporaryValue(id, bv(bits));
function project(operations, controlEffect = { kind: 'fallthrough' }) {
  return lower(createMachineEffectBundle({
    instructionId: 'fixture', architectureId: 'arm64', mode: 'a64', possibleFaults: [],
    origin: { instructionIds: ['fixture'] }, operations, controlEffect,
    completeness: operations.some((op) => op.kind === 'intrinsic') ? 'exact-with-intrinsic' : 'exact',
  }));
}
const results = {};
const check = (group, label, run) => {
  const stats = results[group] ??= { pass: 0, fail: 0 };
  try { run(); stats.pass++; }
  catch (e) {
    if (stats.fail++ === 0) console.error(group, label, e.stack);
    process.exitCode = 1;
  }
};
const value = (id, opcode, inputs, outputs) => ({ id, kind: 'value', opcode, inputs, outputs });
const write = (register, v) => ({ kind: 'register-write', register, value: v });
const x1 = reg('x1', 32);
const x2 = reg('x2', 32);
const t = temp('complement');
const unary = value('not', 'not', [x2], [t]);
function sub({ w = 32, before = [unary], rhs = t, lhs = reg('x1', w), cin = bv(1, 1n), extra = [], after = [],
  metadata = { subtract: true, widthBits: w }, primary = temp('result', w), flags = false } = {}) {
  const c = temp('carry', 1);
  const v = temp('overflow', 1);
  const op = { ...value('awc', 'add-with-carry', [lhs, rhs, cin, ...extra], [primary, c, v]), metadata };
  const output = project([...before, op, ...after, write(reg('x0', w), primary), ...(flags ? [write(reg('x9', 1), c), write(reg('x10', 1), v)] : [])]);
  return output.filter((i) => i.effectOperationId === 'awc');
}

// Bit induction: reference addition of raw has initial carry=1. Legacy
// subtraction of reconstructed y has initial borrow=0. At each bit prove
// equal result and carry_out = 1 - borrow_out for every predecessor state.
// This covers all signed/unsigned words modulo 2^w without sampling x or y.
// Live C/V are explicitly UNKNOWN in v1, never assigned a fabricated value.
function proveBitStep() {
  for (const x of [0, 1]) for (const raw of [0, 1]) for (const borrow of [0, 1]) {
    const sum = x + raw + (1 - borrow);
    const diff = x - (1 - raw) - borrow;
    assert.equal(sum & 1, diff & 1);
    assert.equal(Math.floor(sum / 2), 1 - Number(diff < 0));
  }
}
proveBitStep();
for (let w = 1; w <= 64; w++) {
  const mask = (1n << BigInt(w)) - 1n;
  check('literal', w, () => {
    // Verify the emitted operation itself satisfies both premises of the
    // induction. The production matcher also checks y + raw == mask exactly.
    for (const raw of [0n, 1n, mask >> 1n, mask, mask ^ (mask / 3n)]) {
      const [out, flags] = sub({ w, before: [], rhs: bv(w, raw), flags: true });
      assert.equal(out.op, OP.BIN);
      assert.equal(out.sub, 'sub');
      assert.equal(out.dstBits, w);
      assert.deepEqual(out.srcs[0], { t: 'reg', reg: 'x1', bits: w });
      assert.deepEqual(out.srcs[1], { t: 'imm', value: mask - raw, bits: w });
      assert.equal(flags.op, OP.UNKNOWN);
      assert.equal(flags.dstReg, '$me:carry');
      assert.deepEqual(flags.extraWrites, ['$me:overflow']);
    }
  });
  check('domains', w, () => {
    const wrong = w === 64 ? 1 : w + 1;
    const valid = { w, before: [], rhs: bv(w, 0n) };
    for (const difference of [
      { rhs: bv(wrong, 0n) }, { lhs: reg('x1', wrong) }, { primary: temp('result', wrong) },
      { cin: bv(1, 0n) }, { cin: bv(2, 1n) }, { metadata: { subtract: true, widthBits: wrong } },
      { extra: [bv(w, 0n)] }, { rhs: reg('x2', w) }, { rhs: bv(w) },
    ]) assert.equal(sub({ ...valid, ...difference })[0].op, OP.UNKNOWN);
  });
  check('not', w, () => {
    const rhs = temp('n', w);
    const before = [value('not', 'not', [reg('x2', w)], [rhs])];
    const [out] = sub({ w, rhs, before });
    assert.equal(out.op, OP.BIN);
    assert.equal(out.sub, 'sub');
    assert.equal(out.dstBits, w);
    assert.deepEqual(out.srcs, [{ t: 'reg', reg: 'x1', bits: w }, { t: 'reg', reg: 'x2', bits: w }]);
  });
}
const replaced = temp('input');
for (const [label, args] of Object.entries({
  plain: { before: [], rhs: x2 }, unproved: { before: [] },
  undefinedNot: { before: [{ ...unary, undefinedResult: { widthBits: 32, mask: '0xffffffff', class: 'fully', reason: 'synthetic unknown' } }] },
  binaryNot: { before: [{ ...unary, inputs: [x2, x1] }] },
  multiNot: { before: [{ ...unary, outputs: [temp('other'), t] }] },
  future: { before: [], after: [unary] },
  interveningRegister: { before: [unary, write(x2, bv(32, 7n))] },
  interveningTemp: { before: [value('def', 'mov', [x1], [replaced]), { ...unary, inputs: [replaced] }, value('rewrite', 'mov', [x2], [replaced])] },
  interveningRead: { before: [unary, { kind: 'register-read', register: x1, value: t }] },
  constantTypeOnly: { before: [], rhs: bv(32) },
  mixedLiteral: { before: [], rhs: bv(8, 7n) },
  mixedLhs: { lhs: reg('x1', 16) }, mixedUse: { rhs: temp('complement', 16) },
  mixedDefinition: { before: [{ ...unary, outputs: [temp('complement', 8)] }] },
  mixedNotInput: { before: [{ ...unary, inputs: [reg('x2', 8)] }] },
  inconsistentMetadata: { metadata: { subtract: true, widthBits: 64 } },
  tooMany: { extra: [x2] }, wrongCarry: { cin: bv(1, 0n) },
  wideCarry: { cin: bv(32, 1n) }, carryRegister: { cin: reg('flags', 1) },
})) check('guard', label, () => {
  const [out] = sub(args);
  assert.equal(out.op, OP.UNKNOWN, label);
  assert.equal(out.reason, 'unrepresentable-value-op:add-with-carry');
});
check('guard', 'later redefinition cannot invalidate an already captured result', () => {
  const [out] = sub({ after: [value('later', 'mov', [x1], [t])] });
  assert.equal(out.op, OP.BIN);
  assert.equal(out.srcs[1].reg, 'x2');
});
check('guard', 'temporary stays live through independent physical write', () => {
  const [out] = sub({ before: [value('def', 'mov', [x1], [replaced]), { ...unary, inputs: [replaced] }, write(x2, bv(32, 0n))] });
  assert.equal(out.op, OP.BIN);
  assert.equal(out.srcs[1].reg, '$me:input');
});
check('guard', 'physical carry may not disappear as a dead temporary', () => {
  const op = { ...value('awc', 'add-with-carry', [x1, t, bv(1, 1n)], [reg('x0', 32), { kind: 'flag', flagId: 'C', widthBits: 1 }]),
    metadata: { subtract: true, widthBits: 32 } };
  const out = project([unary, op]).filter((i) => i.effectOperationId === 'awc');
  assert.equal(out[0].op, OP.BIN);
  assert.equal(out[1].op, OP.UNKNOWN);
  assert.equal(out[1].dstReg, '$flag:C');
});
check('guard', 'arithmetic add remains available', () => {
  const [out] = sub({ before: [], rhs: x2, cin: bv(1, 0n), metadata: { subtract: false } });
  assert.equal(out.op, OP.BIN);
  assert.equal(out.sub, 'add');
});
const at = (n) => bv(64, BigInt(n));
const access = (addressExpr) => ({ space: 'memory', widthBits: 32, endian: 'little', addressExpr });
const algebra = (kind, left, right) => ({ kind, left, right });
const abs = at(0x1234);
const nested = algebra('add', abs, at(8));
for (const [label, expr, expected] of [
  ['absolute additive', nested, 0x123cn],
  ['literal on left', algebra('add', at(8), nested), 0x1244n],
  ['nested subtraction', algebra('sub', nested, at(16)), 0x122cn],
  ['subtract signed offset', algebra('sub', abs, bv(8, 255n)), 0x1235n],
  ['signed offset on left', algebra('add', bv(8, 255n), nested), 0x123bn],
  ['register base minus literal', algebra('sub', reg('x5', 64), at(4)), -4n],
  ['indexed subtract not add', algebra('sub', reg('x5', 64), reg('x6', 64)), null],
]) {
  for (const kind of ['memory-read', 'memory-write']) check('address', label + kind, () => {
    const [out] = project([{ kind, access: access(expr), value: x1 }]);
    assert.equal(out.addr.disp, expected, label);
    if (expected > 0n) assert.equal(out.addr.absolute, expected);
    if (expected === -4n) assert.equal(out.addr.base, 'x5');
    if (expected === null) assert.equal(out.addr.index, null);
  });
}
const target = temp('target', 64);
const compute = value('make', 'add', [reg('x5', 64), at(8)], [target]);
for (const scope of ['memoryRead', 'memoryWrite']) check('summary', scope, () => {
  const effectSummary = {
    inputs: [], outputs: [], registersRead: [], registersWritten: [],
    memoryRead: { scope: 'none' }, memoryWrite: { scope: 'none' }, controlEffects: [],
    [scope]: { scope: 'accesses', accesses: [access(algebra('add', target, at(4)))] },
    determinism: 'deterministic', symbolicDetail: 'summary-only',
  };
  const out = project([compute, { kind: 'intrinsic', intrinsicId: 'synthetic', effectSummary }]);
  assert.equal(out[0].effectOperationId, 'make');
  assert.equal(out[1].op, OP.CLOBBER);
});
const condition = reg('x2', 32);
const a = at(0x2000);
const b = at(0x2004);
const c = at(0x2008);
check('control', 'array branch', () => assert.equal(project([], { kind: 'branch', targets: [a] })[0].target, 0x2000n));
check('control', 'direct conditional', () => {
  const [out] = project([], { kind: 'conditional-branch', condition, targets: [a, b] });
  assert.equal(out.target, 0x2000n);
  assert.deepEqual(out.fallthrough, b);
  assert.deepEqual(out.targets, [a, b]);
});
check('control', 'explicit takes precedence', () => {
  const [out] = project([], { kind: 'conditional-branch', condition, target: c, fallthrough: a, targets: [a, b] });
  assert.equal(out.target, 0x2008n);
  assert.deepEqual(out.fallthrough, a);
});
check('control', 'temporary target survives', () => {
  const [maker, out] = project([compute], { kind: 'conditional-branch', condition, targets: [target, b] });
  assert.equal(maker.effectOperationId, 'make');
  assert.equal(out.target, null);
  assert.deepEqual(out.targets, [target, b]);
});
check('control', 'explicit indirect stays indirect', () => {
  const [maker, out] = project([compute], { kind: 'conditional-branch', condition, target, targets: [a, b] });
  assert.equal(maker.effectOperationId, 'make');
  assert.equal(out.target, null);
});
check('control', 'enumerated indirect is not a fixed direct target', () => {
  const [out] = project([], { kind: 'indirect', targets: [a, b] });
  assert.equal(out.indirect, true);
  assert.equal(out.target, null);
  assert.deepEqual(out.architectureControlEffect.targets, [a, b]);
});
console.log(JSON.stringify(results));
