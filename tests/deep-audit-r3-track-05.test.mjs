import test from 'node:test';
import assert from 'node:assert/strict';

import { refineComparisonFacts, fullFact, singletonFact } from '../js/decompiler/phase8/range.js';
import { bitvector } from '../js/decompiler/phase8/bitvector.js';
import { enhanceSemanticDecompilation } from '../js/decompiler/pipeline-core.js';
import { expr } from '../js/decompiler/ast/nodes.js';
import { evaluateExpression, verifyRewrite } from '../js/decompiler/verify/equivalence.js';

// ---------------------------------------------------------------------------
// R3-T5-1: refineComparisonFacts must fail closed on mixed-width comparisons
// ---------------------------------------------------------------------------
test('R3-T5-1: refineComparisonFacts rejects mixed-width single-constant comparisons without truncating', () => {
  const left32 = fullFact(32, { valueId: 1 });
  const right64ZeroLow = singletonFact(bitvector(0x1_0000_0000n, 64), { valueId: 2 });
  const right64FiveLow = singletonFact(bitvector(0x1_0000_0005n, 64), { valueId: 3 });

  // Before fix, 0x1_0000_0000n was truncated to 32-bit 0n, producing emptyRange(32) for ult
  const refRightConst = refineComparisonFacts('ult', left32, right64ZeroLow, true);
  assert.equal(refRightConst.size, 0, 'mixed-width ult with 64-bit constant on RHS must not refine');

  const refRightConstEq = refineComparisonFacts('eq', left32, right64FiveLow, true);
  assert.equal(refRightConstEq.size, 0, 'mixed-width eq with 64-bit constant on RHS must not refine');

  // Mirror case: 64-bit constant on LHS, 32-bit variable on RHS
  const refLeftConst = refineComparisonFacts('ugt', right64ZeroLow, left32, true);
  assert.equal(refLeftConst.size, 0, 'mixed-width ugt with 64-bit constant on LHS must not refine');

  // Positive control: matching 32-bit widths still refine normally
  const right32 = singletonFact(bitvector(5n, 32), { valueId: 4 });
  const refSameWidth = refineComparisonFacts('ult', left32, right32, true);
  assert.equal(refSameWidth.size, 1);
  assert.equal(refSameWidth.get(1).range.lower, 0n);
  assert.equal(refSameWidth.get(1).range.upper, 4n);
});

// ---------------------------------------------------------------------------
// R3-T5-2: pipeline-core expr.field receives bit width (bytes * 8), not bytes
// ---------------------------------------------------------------------------
test('R3-T5-2: pipeline-core passes bit width (size * 8) to expr.field for field locations', () => {
  const value = (id, kind = 'arg', bits = 64) => ({ id, kind, reg: `x${id}`, bits, signed: false, uses: [], def: null, const: null });
  const basePtr = value(1, 'arg', 64);
  const loaded32 = value(2, 'def', 32);
  const loaded64 = value(3, 'def', 64);
  const loadedDefault = value(4, 'def', 64);
  const instructions = [];
  const addInst = (op, dst, args, extra = {}) => {
    const row = instructions.length;
    const inst = { id: 10 + row, row, address: 0x2000n + BigInt(row * 4), block: 0, op, dst, args: args.map((v) => ({ value: v })), ...extra };
    if (dst) dst.def = inst;
    for (const v of args) v.uses.push(inst);
    instructions.push(inst);
    return inst;
  };

  const load32 = addInst('load', loaded32, [], { loc: { kind: 'field', key: 'field:1:4', disp: 4n, size: 4, base: basePtr } });
  const load64 = addInst('load', loaded64, [], { loc: { kind: 'field', key: 'field:1:8', disp: 8n, size: 8, base: basePtr } });
  const loadDefault = addInst('load', loadedDefault, [], { loc: { kind: 'field', key: 'field:1:16', disp: 16n, size: 0, base: basePtr } });
  const store32 = addInst('store', null, [loaded32], { loc: { kind: 'global', key: 'global:1', address: 0x8000n } });
  const store64 = addInst('store', null, [loaded64], { loc: { kind: 'global', key: 'global:2', address: 0x8008n } });
  const ret = addInst('ret', null, [loadedDefault]);

  const ir = {
    values: [basePtr, loaded32, loaded64, loadedDefault],
    instructions,
    args: new Map([['x1', basePtr]]),
    blocks: [{ index: 0, startRow: 0, endRow: ret.row, pred: [], succ: [], insts: instructions }],
  };
  const seed = {
    semantic: true,
    ir,
    types: { values: new Map(), locations: new Map() },
    lines: [store32, store64, ret].map((inst) => ({ kind: 'stmt', indent: 1, row: inst.row, addr: inst.address, text: inst.op === 'ret' ? 'return old;' : 'old = value;' })),
    warnings: [],
    evidence: [],
    coverage: { mode: 'structured' },
    summary: '',
  };

  const result = enhanceSemanticDecompilation(seed, { calls: [] }, {
    deterministicTransforms: true,
    fieldFor: (_reg, off) => ({ name: `member_${off.toString()}` }),
  });

  const fieldRecords = (result.rewriteProof || []).filter((r) => r.rule === 'render-field-access');
  const byInst = new Map(fieldRecords.map((r) => [r.before, r.after]));
  assert.ok(byInst.get(`memory:load:${load32.id}`)?.includes(':32:'), `expected 32-bit field key, got ${byInst.get(`memory:load:${load32.id}`)}`);
  assert.ok(byInst.get(`memory:load:${load64.id}`)?.includes(':64:'), `expected 64-bit field key, got ${byInst.get(`memory:load:${load64.id}`)}`);
  assert.ok(byInst.get(`memory:load:${loadDefault.id}`)?.includes(':64:'), `expected fallback 64-bit field key, got ${byInst.get(`memory:load:${loadDefault.id}`)}`);

  const valMap = new Map((result.semanticAst?.values || []).map((v) => [v.valueId, v.expression]));
  assert.equal(valMap.get(loaded32.id)?.location?.expression?.bits, 32);
  assert.equal(valMap.get(loaded64.id)?.location?.expression?.bits, 64);
  assert.equal(valMap.get(loadedDefault.id)?.location?.expression?.bits, 64);
});

// ---------------------------------------------------------------------------
// R3-T5-3: evaluateExpression min/max normalizes operands to node bits
// ---------------------------------------------------------------------------
test('R3-T5-3: evaluateExpression normalizes min/max operands to intrinsic width', () => {
  const x32 = expr.variable('x', 32, false);
  const c64 = expr.constant(0x1_0000_0005n, 64, false); // 32-bit value is 5n

  // Unsigned min/max
  const selMin = expr.select(expr.compare('lt', x32, c64, false), x32, c64, 32, false);
  const intrMin = expr.intrinsic('min', [x32, c64], 32, false);
  assert.equal(evaluateExpression(intrMin, { x: 10n }), 5n);
  const vrMin = verifyRewrite(selMin, intrMin, { widths: [32], samples: [0n, 4n, 5n, 10n, 0xffffffffn] });
  assert.equal(vrMin.equivalent, true);

  const selMax = expr.select(expr.compare('gt', x32, c64, false), x32, c64, 32, false);
  const intrMax = expr.intrinsic('max', [x32, c64], 32, false);
  assert.equal(evaluateExpression(intrMax, { x: 3n }), 5n);
  const vrMax = verifyRewrite(selMax, intrMax, { widths: [32], samples: [0n, 3n, 5n, 10n, 0xffffffffn] });
  assert.equal(vrMax.equivalent, true);

  // Signed min/max: 0x1_ffff_fffen has 32-bit signed value -2 (unsigned 0xfffffffe)
  const xs32 = expr.variable('x', 32, true);
  const cs64 = expr.constant(0x1_ffff_fffen, 64, true);
  const intrSMin = expr.intrinsic('min', [xs32, cs64], 32, true);
  assert.equal(evaluateExpression(intrSMin, { x: 0n }), 0xffff_fffen);
  const intrSMax = expr.intrinsic('max', [xs32, cs64], 32, true);
  assert.equal(evaluateExpression(intrSMax, { x: 0xffff_fff0n }), 0xffff_fffen);
});
