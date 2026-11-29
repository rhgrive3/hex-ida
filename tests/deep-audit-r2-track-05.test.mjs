import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { expr } from '../js/decompiler/ast/nodes.js';
import { printExpression } from '../js/decompiler/pretty/c.js';
import { closeFunctionOutput, fixedWidthPreludeLines, isHelperPreludeLine } from '../js/decompiler/c-output-closure.js';
import { isCppReceiverAlias } from '../js/decompiler/cxx-evidence.js';
import { findIrConstantComparisons } from '../js/dataflow-ir-compare.js';
import { OP } from '../js/ir-base.js';

// R2-T5-1 [ADJUST]: c-output-closure emits guarded #ifndef INT*_MIN prelude & excludes INT*_MIN from local decls
test('R2-T5-1: closeFunctionOutput defines INT*_MIN macros self-contained without declaring them as local variables', () => {
  const a = expr.variable('a', 64, true);
  const b = expr.variable('b', 64, true);
  const div64 = printExpression(expr.binary('sdiv', a, b, 64, true));
  assert.match(div64, /\bINT64_MIN\b/);

  const closed64 = closeFunctionOutput({
    lines: [
      { kind: 'sig', indent: 0, text: 'int64_t f(int64_t a, int64_t b) {' },
      { kind: 'stmt', indent: 1, text: `return ${div64};` },
      { kind: 'ctrl', indent: 0, text: '}' },
    ],
  });
  assert.match(closed64.pseudocode, /#ifndef INT64_MIN\n#define INT64_MIN \(-9223372036854775807LL - 1LL\)\n#endif/);
  assert.doesNotMatch(closed64.pseudocode, /\b(?:u?int\d+(?:_t)?)\s+INT64_MIN\s*;/);
  assert.equal(isHelperPreludeLine('#ifndef INT64_MIN'), true);
  assert.equal(isHelperPreludeLine('#define INT64_MIN (-9223372036854775807LL - 1LL)'), true);

  // 8-bit INT8_MIN also pulls in int8_t dependency automatically
  const prelude8 = fixedWidthPreludeLines('int f(int x) { return x == INT8_MIN; }').map((l) => l.text).join('\n');
  assert.match(prelude8, /typedef __INT8_TYPE__ int8_t;/);
  assert.match(prelude8, /#ifndef INT8_MIN\n#define INT8_MIN \(\(int8_t\)\(-127 - 1\)\)\n#endif/);
});

// R2-T5-2: cxx-evidence receiverAliasClosure checks sp SSA base.id / frameEpoch and non-sp/indexed stack stores
test('R2-T5-2: isCppReceiverAlias rejects cross-epoch sp reload and indexed/non-sp stack stores', () => {
  const rec = { canonicalValueId: 1, digest: 'rec-d1' };
  const thisVal = { id: 1, bits: 64, reg: 'x0' };
  const sp1 = { id: 10, bits: 64, reg: 'sp' };
  const sp2 = { id: 11, bits: 64, reg: 'sp' };
  const reloadedSame = { id: 20, bits: 64 };
  const reloadedDiffSp = { id: 21, bits: 64 };

  const store1 = { op: 'store', loc: { kind: 'stack', base: sp1, disp: 8, size: 8, frameEpoch: 1 }, args: [{ value: thisVal }] };
  const loadSame = { op: 'load', dst: reloadedSame, loc: { kind: 'stack', base: sp1, disp: 8, size: 8, frameEpoch: 1 } };
  const loadDiff = { op: 'load', dst: reloadedDiffSp, loc: { kind: 'stack', base: sp2, disp: 8, size: 8, frameEpoch: 2 } };
  reloadedSame.def = loadSame;
  reloadedDiffSp.def = loadDiff;

  const ir1 = { instructions: [store1, loadSame, loadDiff] };
  assert.equal(isCppReceiverAlias(reloadedSame, rec, ir1), true);
  assert.equal(isCppReceiverAlias(reloadedDiffSp, rec, ir1), false);

  // Non-sp stack store invalidates stack reload alias closure
  const x8 = { id: 12, bits: 64, reg: 'x8' };
  const otherVal = { id: 30, bits: 64 };
  const aliasedStore = { op: 'store', loc: { kind: 'stack', base: x8, disp: 8, size: 8 }, args: [{ value: otherVal }] };
  const ir2 = { instructions: [store1, aliasedStore, loadSame] };
  assert.equal(isCppReceiverAlias(reloadedSame, rec, ir2), false);

  // Indexed sp store invalidates stack reload alias closure
  const idxVal = { id: 13, bits: 64, reg: 'x9' };
  const indexedStore = { op: 'store', loc: { kind: 'stack', base: sp1, disp: 8, size: 8 }, addr: { base: sp1, index: idxVal, disp: 8 }, args: [{ value: otherVal }] };
  const ir3 = { instructions: [store1, indexedStore, loadSame] };
  assert.equal(isCppReceiverAlias(reloadedSame, rec, ir3), false);
});

// R2-T5-3: dataflow-ir-compare provenConstant refuses shifted/extended OP.MOV
test('R2-T5-3: findIrConstantComparisons does not fold shifted OP.MOV to unshifted constant', () => {
  const c1 = { id: 1, bits: 64, const: 1n };
  const shiftedVal = { id: 2, bits: 64 };
  const movShifted = {
    id: 10, op: OP.MOV, sub: 'copy', row: 0, dst: shiftedVal,
    args: [{ value: c1, bits: 64, shift: { op: 'lsl', amount: 16 } }],
  };
  shiftedVal.def = movShifted;
  const x0 = { id: 3, bits: 64, reg: 'x0' };
  const cmpInst = {
    id: 11, op: OP.CMP, sub: 'sub', row: 1, bits: 64,
    args: [{ value: x0, bits: 64 }, { value: shiftedVal, bits: 64 }],
  };
  const model = {
    instructions: [
      { addr: 0x1000n, text: 'mov x1, #1, lsl #16' },
      { addr: 0x1004n, text: 'cmp x0, x1' },
    ],
  };
  const ir = { instructions: [movShifted, cmpInst], values: [c1, shiftedVal, x0], blocks: [] };
  const comparisons = findIrConstantComparisons(model, {}, ir);
  assert.equal(comparisons.length, 0, 'shifted OP.MOV must not produce unshifted constant comparison');
});

// R2-T5-4: Zero localeCompare() calls remain in Track 5 Phase 8 and compat modules
test('R2-T5-4: no localeCompare() calls remain in Track 5 Phase 8 and semantic compat files', () => {
  const files = [
    '../js/decompiler/phase8/analysis-identity.js',
    '../js/decompiler/phase8/aggregates.js',
    '../js/decompiler/phase8/index.js',
    '../js/decompiler/phase8/providers.js',
    '../js/decompiler/phase8/sccp.js',
    '../js/decompiler/phase8/structuring.js',
    '../js/semantics/compat/semantic-ir-v2-to-v1-core.js',
    '../js/semantics/compat/semantic-ir-v2-to-v1-finalize.js',
  ];
  for (const rel of files) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\.localeCompare\s*\(/, `unexpected localeCompare in ${rel}`);
  }
});
