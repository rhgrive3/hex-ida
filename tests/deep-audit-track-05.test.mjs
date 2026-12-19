import test from 'node:test';
import assert from 'node:assert/strict';

import { OP, VK, branchConstraints, rangeOnBranch as publicRangeOnBranch } from '../js/ir.js';
import { rangeOnBranch } from '../js/ir-base.js';
import { annotateValueRanges, shiftedConst } from '../js/semantics/compat/legacy-value-ranges.js';
import { propagateExactLegacyConstants } from '../js/ir-core.js';
import { expr } from '../js/decompiler/ast/nodes.js';
import { printExpression } from '../js/decompiler/pretty/c.js';
import { runSccpPass, SCCP_PASS } from '../js/decompiler/phase8/sccp.js';
import { runInductionPass, INDUCTION_PASS, resolveStep } from '../js/decompiler/phase8/induction.js';
import { seedAnalysisState, runPassTransaction } from '../js/decompiler/phase8/transaction.js';
import { factFromRange, rangeOf, refineFactByComparison } from '../js/decompiler/phase8/range.js';
import { recoverArm64ClangIdiom, recognizeClamp } from '../js/decompiler/idioms/arm64-clang.js';
import { lowerArm64RawAssembly } from '../js/decompiler/arm64-extra-semantics.js';
import { renderValue } from '../js/decompiler/semantic-core.js';
import { recoverFunctionPrototype } from '../js/decompiler/types/prototype.js';
import { exactLegacySameBlockStackStore } from '../js/decompiler/passes/legacy-stack-recovery.js';
import { un as exprUn, regNode, floatNode, render as renderExpr } from '../js/expr.js';
import { elideDeadStackSpills, formatCleanViewLines } from '../js/decompiler/clean-view.js';
import { evaluateExpression } from '../js/decompiler/verify/equivalence.js';
import { computeIntraSsaSlice } from '../js/semantics/ssa/value-slice.js';
import { buildExpressionForTesting } from '../js/decompiler/pipeline-core.js';
import { readFileSync } from 'node:fs';

// N5-1: hasInterveningClobberingCall uses .pred / .succ on projected blocks
test('N5-1: hasInterveningClobberingCall checks singular .pred/.succ', () => {
  const src = readFileSync(new URL('../js/ir-core.js', import.meta.url), 'utf8');
  assert.match(src, /blocks\[retInst\.block\]\?\.pred \|\| blocks\[retInst\.block\]\?\.preds/);
  assert.match(src, /blocks\[cur\]\?\.pred \|\| blocks\[cur\]\?\.preds/);
  assert.match(src, /blocks\[cur\]\?\.succ \|\| blocks\[cur\]\?\.succs/);
});

// N5-2: comparisonOfBranch rejects CMN/TST/FCMP/CCMP and shifted LHS
test('N5-2: rangeOnBranch rejects non-sub CMP (CMN/TST/FCMP), conditional CMP, and shifted LHS', () => {
  const x = { id: 1, bits: 64, range: null };
  const c5 = { id: 2, bits: 64, const: 5n };
  for (const variant of [
    { sub: 'add', extra: {} },
    { sub: 'and', extra: {} },
    { sub: 'fsub', extra: { float: true } },
    { sub: 'sub', extra: { conditional: true } },
  ]) {
    const cmp = { op: OP.CMP, sub: variant.sub, bits: 64, args: [{ value: x, bits: 64 }, { value: c5, bits: 64 }], extra: variant.extra };
    const flags = { id: 3, def: cmp };
    const br = { op: OP.CBR, cond: 'eq', args: [{ value: flags }] };
    assert.equal(rangeOnBranch(null, br, true), null, `expected null for ${variant.sub}`);
  }
  const shiftedCmp = { op: OP.CMP, sub: 'sub', bits: 64, args: [{ value: x, bits: 64, shift: { op: 'lsl', amount: 1 } }, { value: c5, bits: 64 }], extra: {} };
  const brShifted = { op: OP.CBR, cond: 'eq', args: [{ value: { id: 4, def: shiftedCmp } }] };
  assert.equal(rangeOnBranch(null, brShifted, true), null);

  // Baseline plain CMP sub still works
  const plainCmp = { op: OP.CMP, sub: 'sub', bits: 64, args: [{ value: x, bits: 64 }, { value: c5, bits: 64 }], extra: {} };
  const brPlain = { op: OP.CBR, cond: 'eq', args: [{ value: { id: 5, def: plainCmp } }] };
  const res = rangeOnBranch(null, brPlain, true);
  assert.ok(res && res.range.min === 5n && res.range.max === 5n);
});

test('#9993 B277: a partial-width comparison describes the edge, not the entire input', () => {
  const wide = Object.freeze({ bits: 64, signed: false });
  const metadata = { attributes: { machineEffects: { operationMetadata: { widthBits: 32 } } } };
  const cmp = { op: OP.CMP, sub: 'sub', bits: 64, extra: metadata,
    args: [{ value: wide, bits: 64 }, { value: { const: 0x100000000n, bits: 64 } }] };
  const branches = [
    { op: OP.CBR, cond: 'eq', args: [{ value: { def: cmp } }] },
    { op: OP.CBR, extra: { kind: 'cbz' }, args: [{ value: wide, bits: 32 }] },
    { op: OP.CBR, extra: { kind: 'cbnz' }, args: [{ value: wide, bits: 32 }] },
  ];
  const ir = Object.freeze({ instructions: branches });
  const facts = branchConstraints(ir);
  assert.equal(facts.length, branches.length);
  for (const { branch, taken, fallthrough } of facts) {
    const inverted = branch.extra?.kind === 'cbnz';
    assert.equal(taken.condition, inverted ? '!=' : '==');
    assert.equal(fallthrough.condition, inverted ? '==' : '!=');
    for (const edge of [taken, fallthrough]) {
      assert.equal(edge.value, wide);
      assert.equal(edge.constant, 0n);
      assert.equal(edge.range, null);
      assert.equal(edge.zero, 'unknown');
      assert.equal(edge.nullability, 'unknown');
      assert.deepEqual(edge, rangeOnBranch(ir, branch, edge === taken));
    }
  }
  assert.equal(branchConstraints(ir), facts);
});

test('#9993 B277: legacy CMP W8 bounds the low word independently of X8', () => {
  // X8 = 0x100000001 is on the <= 100 edge even though X8 itself exceeds 100.
  const wide = Object.freeze({ bits: 64, reg: 'x8', range: { min: 0x100000001n, max: 0x100000001n } });
  const src = { t: 'reg', reg: 'x8', bits: 32 };
  const cmp = { op: OP.CMP, sub: 'sub', extra: { bits: 32, srcs: [src] },
    args: [{ value: wide, bits: 32 }, { value: { const: 100n, bits: 64 } }] };
  const branch = { op: OP.CBR, cond: 'hi', args: [{ value: { def: cmp } }] };
  for (const query of [rangeOnBranch, publicRangeOnBranch]) {
    const edge = query(null, branch, false);
    assert.notEqual(edge.value, wide);
    assert.equal(edge.value.bits, 32);
    assert.equal(edge.value.source, wide);
    assert.deepEqual(edge.range, { min: 0n, max: 100n });
    assert.equal(query(null, branch).value, edge.value);
    const signed = { ...branch, cond: 'lt' };
    assert.deepEqual(query(null, signed).range, { min: -2147483648n, max: 99n });
    const noProof = { ...cmp, extra: { bits: 32, srcs: [{ ...src, bits: 64 }] } };
    const unbound = query(null, { ...branch, args: [{ value: { def: noProof } }] });
    assert.equal(unbound.value, wide);
    assert.equal(unbound.range, null);
    assert.equal(unbound.nullability, 'unknown');
  }
});

test('#9993 B277: whole-width comparisons still expose useful zero and interval facts', () => {
  for (const bits of [32, 64]) {
    const x = { bits, signed: false };
    const bz = { op: OP.CBR, extra: { kind: 'cbz' }, args: [{ value: x, bits }] };
    const yes = publicRangeOnBranch(null, bz);
    const no = publicRangeOnBranch(null, bz, false);
    assert.deepEqual(yes.range, { min: 0n, max: 0n });
    assert.equal(yes.nullability, 'null');
    assert.equal(no.nullability, 'non-null');
    const cmp = { op: OP.CMP, sub: 'sub', bits, args: [{ value: x }, { value: { bits, const: 100n } }] };
    const below = { op: OP.CBR, cond: 'hi', args: [{ value: { def: cmp } }] };
    assert.deepEqual(publicRangeOnBranch(null, below, false).range, { min: 0n, max: 100n });
  }
});

// N5-3: legacy-value-ranges argumentRange rejects shifted/extended variable operands
test('N5-3: annotateValueRanges does not attach unsound range for shifted variable operand', () => {
  const v1 = { id: 1, bits: 64, const: 10n, range: { min: 10n, max: 10n, bits: 64, signed: false } };
  const v2 = { id: 2, bits: 64, range: { min: 1n, max: 3n, bits: 64, signed: false } };
  const dst = { id: 3, bits: 64, range: null };
  const inst = {
    op: OP.BIN, sub: 'add', dst,
    args: [{ value: v1, bits: 64 }, { value: v2, bits: 64, shift: { op: 'lsl', amount: 2 } }],
  };
  dst.def = inst;
  const ir = { values: [v1, v2, dst], instructions: [inst], blocks: [{ index: 0, insts: [inst], pred: [], succ: [] }] };
  annotateValueRanges(ir);
  assert.equal(dst.range, null);
});

function plainZeroExtendRangeFixture(retained, bits, signed, copies) {
  const input = { id: 1, bits: 64, range: null };
  const output = { id: 2, bits, signed, range: null };
  const extension = { op: OP.UN, sub: 'uxt' + retained, dst: output,
    args: [{ value: input, bits: 64 }] };
  output.def = extension;
  const program = { values: [input, output], instructions: [extension] };
  function addCopy({ from = output, width = bits, argBits = bits, toSigned, shift, extend }) {
    const copied = { id: program.values.length + 1, bits: width, signed: toSigned, range: null };
    const arg = { value: from, bits: argBits, shift, extend };
    const move = { op: OP.MOV, dst: copied, args: [arg] };
    copied.def = move;
    program.instructions.push(move);
    program.values.push(copied);
    return copied;
  }
  const direct = copies.map(addCopy);
  return { input, output, extension, direct, program, addCopy };
}

test('#9993 B7: scalar zero-extension keeps unknown signedness and sound direct copies', () => {
  for (const retained of [8, 16, 32]) {
    for (let bits = 1; bits <= 64; bits++) {
      for (const signed of [true, false, null, undefined]) {
        const expectedPreserved = typeof signed === 'boolean' ? [{ toSigned: signed }]
          : [{ toSigned: signed }, { toSigned: false }, { toSigned: true }];
        const { input, output, direct, program } = plainZeroExtendRangeFixture(retained, bits, signed, expectedPreserved);
        annotateValueRanges(program);
        const width = Math.min(retained, bits);
        const atSignedBoundary = signed === true && width === bits;
        const signBit = 1n << BigInt(bits - 1);
        const expected = {
          min: atSignedBoundary ? -signBit : 0n,
          max: atSignedBoundary ? signBit - 1n : (1n << BigInt(width)) - 1n,
          signed: signed ?? null,
          bits,
        };
        const label = [retained, bits, String(signed)].join('/');
        assert.deepEqual(output.range, expected, label);
        assert.deepEqual(direct[0].range, expected, 'unretyped direct copy ' + label);
        if (typeof signed !== 'boolean') {
          assert.deepEqual(direct[1].range, { ...expected, signed: false }, 'unsigned direct copy ' + label);
          assert.deepEqual(direct[2].range, width < bits ? { ...expected, signed: true } : null,
            'signed direct copy ' + label);
        }
        assert.equal(input.range, null, 'source untouched ' + label);
      }
    }
  }
});

test('#9993 B7: signed direct copy needs an actual same-pass producer and a plain same-width operand', () => {
  const f = plainZeroExtendRangeFixture(8, 32, null, []);
  const range = { min: 0n, max: 255n, bits: 32, signed: null };
  const dangling = { id: 100, bits: 32, signed: null, range, def: f.extension };
  const copiedWithoutProof = f.addCopy({ toSigned: null });
  const cases = [
    { from: dangling, toSigned: true },
    { from: copiedWithoutProof, toSigned: true },
    { toSigned: true, shift: { op: 'lsl', amount: 1 } },
    { toSigned: false, extend: { kind: 'uxt', bits: 8 } },
    { toSigned: true, width: 64 },
    { toSigned: true, width: 64, argBits: 64 }, // Operand tag agrees, producer width does not.
    { toSigned: false, argBits: 16 },
  ].map(f.addCopy);
  const good = f.addCopy({ toSigned: true });
  f.program.values.push(dangling);
  f.output.range = range;
  f.program.instructions.reverse(); // Source is already annotated but occurs after consumers.
  for (let repeat = 0; repeat < 2; repeat++) {
    good.range = null;
    annotateValueRanges(f.program);
    assert.deepEqual(good.range, { ...range, signed: true });
    assert.deepEqual(copiedWithoutProof.range, range);
    for (const { range: inferred } of cases) assert.equal(inferred, null);
  }
  const noProducer = f.addCopy({ toSigned: true });
  f.program.instructions.splice(f.program.instructions.indexOf(f.extension), 1);
  annotateValueRanges(f.program);
  assert.equal(noProducer.range, null);
});

test('#9993 B7: typed binary and join operands retain sound direct zero-extension facts', () => {
  for (const signed of [false, true]) {
    const cases = [
      [OP.BIN, 'add', false, 1n, 1n, 256n],
      [OP.BIN, 'add', true, 1n, 1n, 256n],
      [OP.BIN, 'lshr', false, 1n, 0n, 127n],
      [OP.BIN, 'shl', false, 1n, 0n, 510n],
      [OP.SEL, undefined, false, 300n, 0n, 300n],
      [OP.SEL, undefined, true, 300n, 0n, 300n],
      [OP.PHI, undefined, false, 300n, 0n, 300n],
      [OP.PHI, undefined, true, 300n, 0n, 300n],
    ];
    if (signed) cases.push([OP.BIN, 'sub', false, 1n, -1n, 254n],
      [OP.BIN, 'ashr', false, 1n, 0n, 127n]);
    for (const [op, sub, swap, constant, min, max] of cases) {
      for (const reverseTraversal of [false, true]) {
        const f = plainZeroExtendRangeFixture(8, 16, null, []);
        const other = { id: 3, bits: 16, signed, const: constant };
        const dst = { id: 4, bits: 16, signed, range: null };
        const args = [{ value: f.output, bits: 16 }, { value: other, bits: 16 }];
        if (swap) args.reverse();
        f.program.values.push(other, dst);
        f.program.instructions.push({ op, sub, dst, args });
        if (reverseTraversal) {
          f.output.range = { min: 0n, max: 255n, bits: 16, signed: null };
          f.program.instructions.reverse();
        }
        annotateValueRanges(f.program);
        assert.deepEqual(dst.range, { min, max, bits: 16, signed },
          [op, sub, signed, swap, reverseTraversal].join('/'));
      }
    }
  }
});

test('#9993 B7: direct arithmetic and joins never promote anonymous or transformed ranges', () => {
  const f = plainZeroExtendRangeFixture(8, 16, null, []);
  const unknown = { id: 30, bits: 16, range: { min: 0n, max: 255n, bits: 16, signed: null } };
  const one = { id: 31, bits: 16, signed: true, const: 1n };
  f.program.values.push(unknown, one);
  for (const [op, sub] of [[OP.BIN, 'add'], [OP.SEL], [OP.PHI]]) {
    for (const operand of [
      { value: unknown, bits: 16 },
      { value: f.output, bits: 8 },
      { value: f.output, bits: 16, shift: { op: 'lsl', amount: 1 } },
      { value: f.output, bits: 16, extend: { op: 'uxtb' } },
    ]) {
      const dst = { id: f.program.values.length + 100, bits: 16, signed: true, range: null };
      f.program.values.push(dst);
      f.program.instructions.push({ op, sub, dst, args: [operand, { value: one, bits: 16 }] });
    }
  }
  annotateValueRanges(f.program);
  for (const dst of f.program.values.slice(4)) assert.equal(dst.range, null);
});

test('#9993 B8: legacy scalar extension and shift preserve their declared order', () => {
  const fixtures = [
    { raw: 1n, bits: 16, extend: { op: 'uxtb', amount: 2 }, shift: { op: 'lsl', amount: 1 }, expected: 8n },
    { raw: 0x80n, bits: 16, extend: { op: 'sxtb', amount: 1 }, shift: { op: 'lsr', amount: 2 }, expected: 0x3fc0n },
    { raw: 0x80n, bits: 16, extend: { op: 'uxtb', amount: 1 }, shift: { op: 'lsr', amount: 2 }, expected: 0x40n },
    { raw: 0xffn, bits: 16, extend: 'SXTB', expected: 0xffffn },
    { raw: 0xffn, bits: 16, extend: 'uxtb', expected: 0xffn },
    { raw: 0x81n, bits: 8, shift: { op: 'ror', amount: 1 }, expected: 0xc0n },
    { raw: 0xffn, extend: 'sxtb', expected: 0xffffffffffffffffn },
  ];
  for (const { raw, bits, extend, shift, expected } of fixtures) {
    const value = { id: 1, bits, const: raw };
    const arg = { value, extend, shift };
    const dst = { id: 2, bits, const: null };
    dst.def = { op: OP.MOV, sub: 'copy', dst, args: [arg] };
    assert.equal(shiftedConst(arg), expected, 'use source width, or 64 if it was omitted');
    propagateExactLegacyConstants({ values: [value, dst] });
    assert.equal(dst.const, expected, 'exact scalar evaluator uses the same declared order');
  }
  assert.equal(shiftedConst({ value: { bits: 8, const: 0x80n }, extend: 'sxtb' }, 16), 0xff80n);
});

test('#9993 B8: scalar range folding consumes composed modifiers and guards typed widths', () => {
  const a = { id: 1, bits: 16, signed: false, range: { min: 2n, max: 3n, bits: 16, signed: false } };
  const b = { id: 2, bits: 16, signed: false, const: 1n, range: null };
  const dst = { id: 3, bits: 16, signed: false, range: null };
  const args = [{ value: a }, { value: b, extend: { op: 'uxtb', amount: 2 }, shift: { op: 'lsl', amount: 1 } }];
  annotateValueRanges({ values: [a, b, dst], instructions: [{ op: OP.BIN, sub: 'add', dst, args }] });
  assert.deepEqual(dst.range, { min: 10n, max: 11n, bits: 16, signed: false });

  const omitted = { id: 4, signed: false, const: 7n, range: null };
  const explicitZero = { id: 5, bits: 0, signed: false, const: 7n, range: null };
  const invalidDst = { id: 6, bits: 0, signed: false, range: null };
  const omittedDst = { id: 7, signed: false, range: null };
  annotateValueRanges({
    values: [omitted, explicitZero, invalidDst, omittedDst],
    instructions: [
      { op: OP.UN, sub: 'uxt8', dst: invalidDst, args: [{ value: omitted }] },
      { op: OP.MOV, dst: omittedDst, args: [{ value: omitted }] },
    ],
  });
  assert.deepEqual(omitted.range, { min: 7n, max: 7n, bits: 64, signed: false });
  assert.deepEqual(omittedDst.range, omitted.range);
  assert.equal(explicitZero.range, null);
  assert.equal(invalidDst.range, null);
});

// N5-4: pretty/c.js parenthesizes mul(a, div(b, c)) and madd/msub div RHS without breaking mul(a, mul(b, c))
test('N5-4: printExpression parenthesizes non-associative div/mod RHS under mul and madd/msub', () => {
  const a = expr.variable('a', 64, false);
  const b = expr.variable('b', 64, false);
  const c = expr.variable('c', 64, false);
  const d = expr.variable('d', 64, false);
  const divBC = expr.binary('udiv', b, c, 64, false);
  const mulDiv = expr.binary('mul', a, divBC, 64, false);
  assert.equal(printExpression(mulDiv), 'a * (uint64_t)(c == 0 ? 0 : b / c)');

  const divConst = expr.binary('udiv', b, expr.constant(2n, 64, false), 64, false);
  const mulDivConst = expr.binary('mul', a, divConst, 64, false);
  assert.equal(printExpression(mulDivConst), 'a * (b / 2)');

  const maddDiv = expr.intrinsic('madd', [a, divConst, d], 64, false);
  assert.equal(printExpression(maddDiv), 'a * (b / 2) + d');

  // Associative mul(a, mul(b, c)) remains unparenthesized per Gate 1 ADJUST
  const mulMul = expr.binary('mul', a, expr.binary('mul', b, c, 64, false), 64, false);
  assert.equal(printExpression(mulMul), 'a * b * c');
});

// N5-5 & N5-6: Phase 8 SCCP entry-block loop header & refinementForCondition modifiers
test('N5-5 & N5-6: SCCP entry-block loop header keeps entry baseline & ignores unlowered condition modifiers', () => {
  const x = { id: 1, bits: 32, kind: VK.ARG };
  const c10 = { id: 2, bits: 32, const: 10n };
  const cmpPlain = { id: 10, op: 'bin', sub: 'ult', dst: { id: 3, bits: 1 }, args: [{ value: x }, { value: c10 }] };
  cmpPlain.dst.def = cmpPlain;
  const br0 = { id: 11, op: 'cbr', conditionValue: cmpPlain.dst, args: [{ value: cmpPlain.dst }], targets: [0, 1] };
  const ret1 = { id: 12, op: 'ret', args: [{ value: x }] };
  const b0 = { index: 0, isEntry: true, insts: [cmpPlain, br0], phis: [], pred: [0], succ: [0, 1], successorEdges: [{ to: 0, kind: 'conditional-true' }, { to: 1, kind: 'conditional-false' }] };
  const b1 = { index: 1, insts: [ret1], phis: [], pred: [0], succ: [], successorEdges: [] };
  const ir = { name: 'n5_5', blocks: [b0, b1], entry: 0, values: [x, c10, cmpPlain.dst], instructions: [cmpPlain, br0, ret1], origin: { instructionIds: ['i1'] } };
  const analysis = seedAnalysisState(ir);
  const tx = runPassTransaction(analysis, { descriptor: SCCP_PASS, run: runSccpPass }, { ir, analysis });
  assert.equal(tx.committed, true);
  const ranges = analysis.get('ranges');
  assert.ok(ranges);
  const entryFactX = ranges.blockEntryFacts.get(0)?.get(1);
  // Entry block must NOT be falsely narrowed to [0, 9] because the implicit function entry edge is unconstrained
  assert.ok(!entryFactX || entryFactX.range.kind === 'full' || entryFactX.range.upper >= 10n);

  // N5-6: shifted operand in condition must not prune edge or refine
  const y = { id: 21, bits: 32, const: 1n };
  const c1 = { id: 22, bits: 32, const: 1n };
  const cmpShift = { id: 23, op: 'bin', sub: 'eq', dst: { id: 24, bits: 1 }, args: [{ value: y, shift: { op: 'lsl', amount: 1 } }, { value: c1 }] };
  cmpShift.dst.def = cmpShift;
  const brShift = { id: 25, op: 'cbr', conditionValue: cmpShift.dst, args: [{ value: cmpShift.dst }], targets: [1, 2] };
  const s0 = { index: 0, isEntry: true, insts: [cmpShift, brShift], phis: [], pred: [], succ: [1, 2], successorEdges: [{ to: 1, kind: 'conditional-true' }, { to: 2, kind: 'conditional-false' }] };
  const s1 = { index: 1, insts: [], phis: [], pred: [0], succ: [], successorEdges: [] };
  const s2 = { index: 2, insts: [], phis: [], pred: [0], succ: [], successorEdges: [] };
  const ir2 = { name: 'n5_6', blocks: [s0, s1, s2], entry: 0, values: [y, c1, cmpShift.dst], instructions: [cmpShift, brShift], origin: { instructionIds: ['i2'] } };
  const a2 = seedAnalysisState(ir2);
  const tx2 = runPassTransaction(a2, { descriptor: SCCP_PASS, run: runSccpPass }, { ir: ir2, analysis: a2 });
  assert.equal(tx2.committed, true);
  const r2 = a2.get('ranges');
  assert.deepEqual([...r2.unreachableBlockIndexes], []);
  for (const ef of r2.edgeFacts.values()) {
    assert.equal(ef.reachable, true);
    assert.equal(ef.facts.size, 0);
  }
});

// N5-7: induction.js post-test latch guard comparing pre-update phi + resolveStep modifier rejection
test('N5-7: induction guardedTripCount adds +1 for post-test pre-update guard & resolveStep rejects shifted/float update', () => {
  const phiVal = { id: 10, bits: 32, signed: true };
  const c1 = { id: 11, bits: 32, const: 1n };
  const badShiftDef = { op: 'bin', sub: 'add', args: [{ value: phiVal }, { value: c1, shift: { op: 'lsl', amount: 1 } }] };
  const badShiftVal = { id: 12, bits: 32, def: badShiftDef };
  assert.equal(resolveStep(badShiftVal, phiVal).step, null);

  const badFloatDef = { op: 'bin', sub: 'add', extra: { float: true }, args: [{ value: phiVal }, { value: c1 }] };
  const badFloatVal = { id: 13, bits: 32, def: badFloatDef };
  assert.equal(resolveStep(badFloatVal, phiVal).step, null);

  // Post-test loop: header (block 1) -> latch (block 2) compares pre-update phi i < 10
  const init0 = { id: 1, bits: 32, const: 0n };
  const step1 = { id: 2, bits: 32, const: 1n };
  const bound10 = { id: 3, bits: 32, const: 10n };
  const iPhi = { id: 4, bits: 32, signed: true };
  const iNext = { id: 5, bits: 32, signed: true };
  const condVal = { id: 6, bits: 1 };
  const phiInst = { id: 100, op: 'phi', dst: iPhi, incoming: [{ from: 0, value: init0 }, { from: 2, value: iNext }] };
  iPhi.def = phiInst;
  const addInst = { id: 101, op: 'bin', sub: 'add', dst: iNext, args: [{ value: iPhi }, { value: step1 }] };
  iNext.def = addInst;
  const cmpInst = { id: 102, op: 'bin', sub: 'slt', dst: condVal, args: [{ value: iPhi }, { value: bound10 }] };
  condVal.def = cmpInst;
  const br0 = { id: 103, op: 'br', targets: [1] };
  const br1 = { id: 104, op: 'br', targets: [2] };
  const cbr2 = { id: 105, op: 'cbr', conditionValue: condVal, args: [{ value: condVal }], targets: [1, 3] };
  const ret3 = { id: 106, op: 'ret', args: [] };

  const b0 = { index: 0, insts: [br0], phis: [], pred: [], succ: [1], successorEdges: [{ to: 1, kind: 'branch' }] };
  const b1 = { index: 1, insts: [br1], phis: [phiInst], pred: [0, 2], succ: [2], successorEdges: [{ to: 2, kind: 'branch' }] };
  const b2 = { index: 2, insts: [addInst, cmpInst, cbr2], phis: [], pred: [1], succ: [1, 3], successorEdges: [{ to: 1, kind: 'conditional-true' }, { to: 3, kind: 'conditional-false' }] };
  const b3 = { index: 3, insts: [ret3], phis: [], pred: [2], succ: [], successorEdges: [] };
  b0.isEntry = true;
  const ir = {
    name: 'n5_7', blocks: [b0, b1, b2, b3], entry: 0,
    values: [init0, step1, bound10, iPhi, iNext, condVal],
    instructions: [br0, phiInst, br1, addInst, cmpInst, cbr2, ret3],
    idom: [0, 0, 1, 2],
    loops: [{ header: 1, latches: [2], nodes: new Set([1, 2]), exits: [3] }],
    origin: { instructionIds: ['i3'] },
  };
  const analysis = seedAnalysisState(ir);
  runPassTransaction(analysis, { descriptor: SCCP_PASS, run: runSccpPass }, { ir, analysis });
  const tx = runPassTransaction(analysis, { descriptor: INDUCTION_PASS, run: runInductionPass }, { ir, analysis });
  assert.equal(tx.committed, true);
  const ind = analysis.get('induction').loops[0].inductions[0];
  // i = 0,1,...,10 -> body runs 11 times!
  assert.equal(ind.tripCount.exact, 11n);
});

// N5-8: pipeline-core compareFromFlags does not drop fallback incoming edge of flag PHI
test('N5-8: compareFromFlags falls back when any incoming flag PHI edge is unlowerable', () => {
  const x = { id: 1, bits: 64, reg: 'x0', kind: VK.ARG };
  const c0 = { id: 2, bits: 64, const: 0n };
  const cmp = { id: 10, op: 'cmp', sub: 'sub', bits: 64, args: [{ value: x }, { value: c0 }] };
  const f1 = { id: 3, def: cmp };
  const f2 = { id: 4, def: null }; // unknown/fallback producer
  const phiFlags = { id: 5, def: { id: 11, op: 'phi', args: [{ value: f1 }, { value: f2 }] } };
  const selDst = { id: 6, bits: 64 };
  const sel = { id: 12, op: 'sel', sub: 'csel', cond: 'eq', dst: selDst, args: [{ value: x }, { value: c0 }, { value: phiFlags }] };
  selDst.def = sel;
  const state = {
    ir: { values: [x, c0, f1, f2, phiFlags, selDst], instructions: [cmp, sel], blocks: [] },
    opts: {},
    expressionMemo: new Map(),
    building: new Set(),
  };
  const built = buildExpressionForTesting(selDst, state);
  assert.equal(built.kind, 'select');
  assert.equal(built.condition.kind, 'var');
  assert.match(built.condition.name, /^condition_/);
});

// N5-9: arm64-clang.js width/signedness agreement (preserving historical nested clamp)
test('N5-9: arm64-clang rejects mismatched signedness/width in recognizeClamp, bit_extract, and bic', () => {
  const x32 = expr.variable('x', 32, true);
  const mixedSigned = expr.intrinsic('min', [
    expr.intrinsic('max', [x32, expr.constant(0n, 32, false)], 32, false),
    expr.constant(10n, 32, true),
  ], 32, true);
  assert.equal(recognizeClamp(mixedSigned), null);

  const mixedWidth = expr.intrinsic('min', [
    expr.intrinsic('max', [x32, expr.constant(0n, 32, true)], 32, true),
    expr.constant(10n, 64, true),
  ], 64, true);
  assert.equal(recognizeClamp(mixedWidth), null);

  // bit_extract with mismatched inner source width
  const x64 = expr.variable('x', 64, false);
  const badBfx = expr.binary('and', expr.binary('lshr', x64, expr.constant(4n, 32, false), 32, false), expr.constant(0xfn, 32, false), 32, false);
  assert.equal(recoverArm64ClangIdiom(badBfx), badBfx);
});

// N5-10: arm64-extra-semantics lastCmp reset on case/default/do, ldp 2nd reg, and flag-setting C meta
test('N5-10: lowerArm64RawAssembly invalidates lastCmp on case:, ldp 2nd reg, and flag-setting meta', () => {
  const resCase = lowerArm64RawAssembly({
    lines: [
      { kind: 'stmt', text: '__asm("cmp x0, x1");' },
      { kind: 'ctrl', text: 'case 1:' },
      { kind: 'stmt', text: '__asm("cset x2, eq");' },
    ],
  });
  // After case 1:, lastCmp is cleared so cset must not use (x0 == x1)
  assert.doesNotMatch(resCase.lines[2].text, /x0\s*==\s*x1/);

  const resLdp = lowerArm64RawAssembly({
    lines: [
      { kind: 'stmt', text: '__asm("cmp x0, x1");' },
      { kind: 'stmt', text: '__asm("ldp x8, x1, [sp]");' },
      { kind: 'stmt', text: '__asm("cset x2, eq");' },
    ],
  });
  // ldp overwrote x1 (2nd operand), so lastCmp must be cleared
  assert.doesNotMatch(resLdp.lines[2].text, /x0\s*==\s*x1/);

  const resMeta = lowerArm64RawAssembly({
    lines: [
      { kind: 'stmt', text: '__asm("cmp x0, x1");' },
      { kind: 'stmt', text: 'x2 = x3 - 1;', mnemonic: 'subs' },
      { kind: 'stmt', text: '__asm("cset x4, eq");' },
    ],
  });
  assert.doesNotMatch(resMeta.lines[2].text, /x0\s*==\s*x1/);
});

// N5-11: semantic-core selectAsMinMax rejects fcsel, shifted cmp, and 32-bit cmp
test('N5-11: renderValue does not emit 64-bit min/max for 32-bit csel or shifted cmp', () => {
  const a = { id: 1, bits: 32, reg: 'w0', kind: VK.ARG };
  const b = { id: 2, bits: 32, reg: 'w1', kind: VK.ARG };
  const cmp32 = { id: 10, op: OP.CMP, sub: 'sub', bits: 32, args: [{ value: a, bits: 32 }, { value: b, bits: 32 }], extra: {} };
  const flags = { id: 3, def: cmp32 };
  const dst = { id: 4, bits: 32 };
  const sel = { id: 11, op: OP.SEL, sub: 'csel', cond: 'gt', dst, args: [{ value: a }, { value: b }, { value: flags }] };
  dst.def = sel;
  const ctx = { ir: { values: [a, b, flags, dst], instructions: [cmp32, sel], blocks: [] }, opts: {}, materialNames: new Map(), exprCache: new Map(), exprActive: new Set(), exprNodes: 0, visiting: new Set(), valueMemo: new Map(), activeValues: new Set() };
  const out = renderValue(dst, ctx);
  assert.doesNotMatch(out, /^(?:min|max)\(/);
});

// N5-12: pretty/c.js INT64_MIN literal and out-of-range constant shift normalization
test('N5-12: printExpression formats INT64_MIN safely and normalizes out-of-range constant shifts', () => {
  const int64Min = expr.constant(-(1n << 63n), 64, true);
  assert.equal(printExpression(int64Min), '(-9223372036854775807LL - 1LL)');

  const x = expr.variable('x', 32, false);
  const shl33 = expr.binary('shl', x, expr.constant(33n, 32, false), 32, false);
  assert.match(printExpression(shl33), /<< 1\b/);
  const lshr64 = expr.binary('lshr', x, expr.constant(64n, 32, false), 32, false);
  assert.match(printExpression(lshr64), />> 0\b/);
});

// N5-13: range.js restrictFactToRange returns emptyFact on known-bit contradiction
test('N5-13: refineFactByComparison returns empty range instead of malformed when knownZero conflicts', () => {
  // Even 32-bit value (bit 0 known zero), refined by x == 3
  const evenFact = factFromRange(rangeOf(0n, 100n, 32), { knownZero: 1n, knownOne: 0n });
  const refined = refineFactByComparison(evenFact, 'eq', 3n, true);
  assert.equal(refined.range.kind, 'empty');
  assert.notEqual(refined.status, 'malformed');
});

// N5-14: types/prototype.js hiddenResultRegisterFrom handles null hiddenResultPointer
test('N5-14: recoverFunctionPrototype does not crash when classifier returns hiddenResultPointer: null', () => {
  const ir = { blocks: [{ index: 0, insts: [], phis: [], pred: [], succ: [] }], values: [], instructions: [] };
  const adapter = {
    canonicalRegisterName: (r) => String(r),
    classifyFunctionReturn: () => ({ indirect: false, hiddenResultPointer: null, resultLocation: 'register' }),
  };
  assert.doesNotThrow(() => recoverFunctionPrototype(ir, null, { adapter }));
});

// N5-15: legacy-stack-recovery.js parseStackRange does not misparse :s<size> as offset
test('N5-15: exactLegacySameBlockStackStore detects overlapping partial overwrite on :s<size> keys', () => {
  const store8 = { id: 1, op: 'store', block: 0, row: 1, loc: { kind: 'stack', key: 'stack:sp-16:s8', size: 8 }, args: [{ value: { id: 10 } }] };
  const store4 = { id: 2, op: 'store', block: 0, row: 2, loc: { kind: 'stack', key: 'stack:sp-16:s4', size: 4 }, args: [{ value: { id: 11 } }] };
  const load8 = { id: 3, op: 'load', block: 0, row: 3, loc: { kind: 'stack', key: 'stack:sp-16:s8', size: 8 }, reachingStore: store8 };
  const ir = { blocks: [{ index: 0, insts: [store8, store4, load8] }] };
  assert.equal(exactLegacySameBlockStackStore(load8, ir), null);
});

// N5-16: ir-core.js exactLegacyConstantEntry zext masks by source width
test('N5-16: ir-core.js zext constant folding masks with source width before destination width', () => {
  const src = readFileSync(new URL('../js/ir-core.js', import.meta.url), 'utf8');
  assert.match(src, /else if \(def\.sub === 'zext'\)[\s\S]*BigInt\.asUintN\(dstBits, BigInt\.asUintN\(srcBits, inner\)\)/);
});

// N5-17: expr.js emitUn parenthesizes nested neg/fneg to avoid --x / --1.0
test('N5-17: expr emitUn avoids --x and --1.0 syntax corruption', () => {
  const d0 = regNode('d0', 0);
  const doubleFneg = { k: 'un', op: 'fneg', a: { k: 'un', op: 'fneg', a: d0 } };
  assert.equal(renderExpr(doubleFneg), '-(-d0)');
  const negNegFloat = { k: 'un', op: 'fneg', a: floatNode(-1.5, 64) };
  assert.equal(renderExpr(negNegFloat), '-(-1.5)');
});

// N5-18: clean-view.js preserves surviving multi-line text and inserts ; between label and }
test('N5-18: clean-view preserves surviving lines on partial ARC removal and avoids bare label before }', () => {
  const { lines: elided } = elideDeadStackSpills([
    'void f(void) {',
    '  uint64_t var_8;',
    'loc_1000:',
    '  var_8 = 1;',
    '}',
  ]);
  const joined = elided.join('\n');
  assert.match(joined, /loc_1000:\s*\n\s*;\s*\n\}/);

  const { lines: formatted } = formatCleanViewLines([
    'void f(void) {',
    '  objc_release(x0);\n  return 1;',
    '}',
  ]);
  assert.ok(formatted.some((l) => l.includes('return 1;')));
});

// N5-19: equivalence.js bit_extract width === 0 -> 0n, width > 128 -> null, and masks to n.bits
test('N5-19: evalExpr bit_extract handles width 0, width > 128, and destination width masking', () => {
  const env = { x: 0xffn };
  const bfx0 = expr.intrinsic('bit_extract', [expr.variable('x', 64, false), expr.constant(0n, 64, false), expr.constant(0n, 64, false)], 64, false);
  assert.equal(evaluateExpression(bfx0, env), 0n);

  const bfxWide = expr.intrinsic('bit_extract', [expr.variable('x', 64, false), expr.constant(0n, 64, false), expr.constant(200n, 64, false)], 64, false);
  assert.equal(evaluateExpression(bfxWide, env), null);

  const bfxMask = expr.intrinsic('bit_extract', [expr.variable('x', 64, false), expr.constant(0n, 64, false), expr.constant(16n, 64, false)], 8, false);
  assert.equal(evaluateExpression(bfxMask, { x: 0x1234n }), 0x34n);
});

// N5-20: value-slice.js handles null phi incoming and numeric defNodeId === 0
test('N5-20: computeValueSlice tolerates null phi incoming and traces defNodeId === 0', () => {
  const ssa = {
    nodes: [
      { id: 0, op: 'add', dst: 'v1', srcs: ['v0'] },
      { id: 1, op: 'mov', dst: 'v2', srcs: ['v1'] },
    ],
    phis: [
      { id: 2, dst: 'v3', incoming: [null, { value: 'v2' }] },
    ],
  };
  const slice = computeIntraSsaSlice(ssa, 'v3', { direction: 'backward' });
  assert.ok(slice.nodes.some((n) => n.id === 0), 'node with numeric id 0 must be included in backward slice');
  assert.ok(slice.boundaryInputs.includes('v0'));
});
