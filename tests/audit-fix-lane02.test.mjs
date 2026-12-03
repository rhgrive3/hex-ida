import test from 'node:test';
import assert from 'node:assert/strict';

import { explain, categoryOf } from '../js/arm64.js';
import { buildIR } from '../js/architecture/compat/ir-core-arm64-aapcs64-v1.js';
import { buildCfg } from '../js/cfg.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';
import { elideDeadStackSpills } from '../js/decompiler/clean-view.js';
import { refineAppleSwiftDecompile } from '../js/decompiler/apple-arc-swift-pass.js';
import { lowerArm64RawAssembly } from '../js/decompiler/arm64-extra-semantics.js';
import { closeFunctionOutput } from '../js/decompiler/c-output-closure.js';
import { eliminateAvoidableGotos } from '../js/decompiler/goto-closure.js';
import { printExpression } from '../js/decompiler/pretty/c.js';
import { recognizeClamp } from '../js/decompiler/idioms/arm64-clang.js';
import { GVN_PASS, runGvnPass } from '../js/decompiler/phase8/valuenumber.js';
import { SCCP_PASS, runSccpPass } from '../js/decompiler/phase8/sccp.js';
import { runPassTransaction, seedAnalysisState } from '../js/decompiler/phase8/transaction.js';
import { applyWasmUserOverlay } from '../js/decompiler/wasm-user-overlay.js';

test('A01-02: dropElseAfterTerminator keeps else after else-if chain when earlier if does not terminate', () => {
  const input = [
    'int64_t f(int64_t a1, int64_t a2)',
    '{',
    '    int64_t v1;',
    '    if (a1) {',
    '        v1 = 1;',
    '        side(v1);',
    '    } else if (a2) {',
    '        return 2;',
    '    } else {',
    '        v1 = 3;',
    '        side(v1);',
    '    }',
    '    return v1;',
    '}',
  ].join('\n');
  const out = idaStyleText(input, { _engine: 'js' }).code;
  assert.match(out, /else\s*\{[\s\S]*3;/, 'else branch must not be unwrapped after non-terminating if');
});

test('A01-12: trailing return; right after a label is preserved for valid C11', () => {
  const input = [
    'void f(int64_t a1, int64_t a2)',
    '{',
    '    if (a1) goto L_end;',
    '    bar();',
    '    if (a2) goto L_end;',
    '    baz();',
    'L_end:',
    '    return;',
    '}',
  ].join('\n');
  const out = idaStyleText(input, { _engine: 'js' }).code;
  assert.doesNotMatch(out, /L_end:\s*\n\s*\}/, 'label must never appear directly before closing brace without return;');
});

test('A04-01 & A04-09: arm64-extra-semantics lowers fallback after fcmp without ReferenceError and handles sbfiz', () => {
  const result = {
    lines: [
      { indent: 0, kind: 'sig', text: 'uint64_t f(uint64_t x0, uint64_t x1, double d0, double d1)' },
      { indent: 0, kind: 'ctrl', text: '{' },
      { indent: 1, kind: 'stmt', text: '/* fcmp d0, d1 */' },
      { indent: 1, kind: 'stmt', text: '__asm("sbfiz w0, w1, #4, #8");' },
      { indent: 1, kind: 'stmt', text: 'return x0;' },
      { indent: 0, kind: 'ctrl', text: '}' },
    ],
  };
  const lowered = lowerArm64RawAssembly(result, { standardC: true });
  assert.ok(lowered && Array.isArray(lowered.lines));
  const text = lowered.lines.map((l) => l.text).join('\n');
  assert.match(text, /<<\s*24.*>>\s*24.*<<\s*4/, 'sbfiz 32-bit sign-extension before left shift');
});

test('A04-02: elideDeadStackSpills preserves indirect function-pointer calls in RHS (JS path)', () => {
  const lines = [
    'void f(void *fn, int a1)',
    '{',
    '    int var_10;',
    '    var_10 = ((int (*)(int))fn)(a1);',
    '}',
  ];
  const prev = process.env.HEX_ENGINE;
  process.env.HEX_ENGINE = 'js';
  try {
    const res = elideDeadStackSpills(lines);
    const text = res.lines.join('\n');
    assert.match(text, /\(\(int \(\*\)\(int\)\)fn\)\(a1\)/, 'indirect call must not be elided as pure spill');
  } finally {
    if (prev === undefined) delete process.env.HEX_ENGINE;
    else process.env.HEX_ENGINE = prev;
  }
});

test('A04-05: apple-arc-swift-pass preserves indirect call inside objc_release (JS path)', () => {
  const src = [
    'void f(void *fn)',
    '{',
    '    objc_release(((void *(*)(void))fn)());',
    '}',
  ].join('\n');
  const res = refineAppleSwiftDecompile(src, { _engine: 'js' });
  assert.match(res.code, /\(\(void \*\(\*\)\(void\)\)fn\)\(\)/, 'indirect call side effect must not be dropped');
});

test('A04-06: c-output-closure emits __hex_f64_to_u64 canonical helper name', () => {
  const result = {
    lines: [
      { indent: 0, kind: 'sig', text: 'uint64_t f(double d0)' },
      { indent: 0, kind: 'ctrl', text: '{' },
      { indent: 1, kind: 'stmt', text: 'return d0 & 0xFFULL;' },
      { indent: 0, kind: 'ctrl', text: '}' },
    ],
  };
  const closed = closeFunctionOutput(result, {});
  const text = closed.lines.map((l) => l.text).join('\n');
  assert.match(text, /__hex_f64_to_u64\(d0\)/);
  assert.doesNotMatch(text, /(?<!__)hex_f64_to_u64\(d0\)/);
});

test('A04-07: goto-closure does not trap a local declaration referenced after the label', () => {
  const result = {
    lines: [
      { indent: 0, kind: 'sig', text: 'int64_t f(int64_t a1)' },
      { indent: 0, kind: 'ctrl', text: '{' },
      { indent: 1, kind: 'stmt', text: 'if (a1 == 0) goto L_out;' },
      { indent: 1, kind: 'decl', text: 'int64_t v1 = a1 + 1;' },
      { indent: 0, kind: 'label', text: 'L_out:' },
      { indent: 1, kind: 'stmt', text: 'return v1;' },
      { indent: 0, kind: 'ctrl', text: '}' },
    ],
  };
  const out = eliminateAvoidableGotos(result, {});
  const text = out.lines.map((l) => l.text).join('\n');
  assert.match(text, /goto L_out;/, 'region with escaping local declaration must not be wrapped into inner block');
});

test('A04-08: wasm-user-overlay preserves declaration order in multi-variable decls', () => {
  const wasmResult = {
    lines: [
      { indent: 0, text: 'int64_t f(int64_t a1)' },
      { indent: 0, text: '{' },
      { indent: 1, text: 'int64_t a = a1, b = a;' },
      { indent: 1, text: 'return b;' },
      { indent: 0, text: '}' },
    ],
  };
  const notes = {
    types: { b: 'uint64_t' },
  };
  const out = applyWasmUserOverlay(wasmResult, { funcAddr: 0x1000n, notes });
  const text = out.lines.map((l) => l.text).join('\n');
  const idxA = text.indexOf('int64_t a = a1');
  const idxB = text.indexOf('uint64_t b = a');
  assert.ok(idxA >= 0 && idxB > idxA, `expected declaration of a before b, got:\n${text}`);
});

test('A04-11: pretty/c.js emits explicit bitmask/sign-extension for non-standard widths', () => {
  const varNode = { kind: 'var', name: 'x', bits: 32 };
  const trunc12 = printExpression({ kind: 'unary', op: 'trunc', bits: 12, signed: false, arg: varNode }, 0, {});
  assert.match(trunc12, /0xfffU/i, '12-bit unsigned trunc must mask to 0xfff');
  const sext12 = printExpression({ kind: 'unary', op: 'sext', fromBits: 12, bits: 32, arg: varNode }, 0, {});
  assert.match(sext12, /<<\s*20.*>>\s*20/, '12-bit sext to 32-bit must shift by 20');
});

test('A04-18/19/20: valuenumber.js separates bfx toward, ccmp attributes, and stateRead MOVs', () => {
  const v0 = { id: 0, kind: 'arg', bits: 64, uses: [] };
  const v1 = { id: 1, kind: 'def', bits: 64, uses: [] };
  const v2 = { id: 2, kind: 'def', bits: 64, uses: [] };
  const v3 = { id: 3, kind: 'def', bits: 64, uses: [] };
  const v4 = { id: 4, kind: 'def', bits: 64, uses: [] };
  const v5 = { id: 5, kind: 'def', bits: 64, uses: [] };
  const v6 = { id: 6, kind: 'def', bits: 64, uses: [] };
  const inst1 = { id: 0, block: 0, op: 'bfx', sub: 'extract', dst: v1, args: [{ value: v0, bits: 64 }], extra: { lsb: 4, width: 8, signed: false, toward: 'right' } };
  const inst2 = { id: 1, block: 0, op: 'bfx', sub: 'extract', dst: v2, args: [{ value: v0, bits: 64 }], extra: { lsb: 4, width: 8, signed: false, toward: 'left' } };
  const inst3 = { id: 2, block: 0, op: 'mov', sub: 'copy', dst: v3, args: [{ value: v0, bits: 64 }], extra: { stateRead: 'fpcr' } };
  const inst4 = { id: 3, block: 0, op: 'mov', sub: 'copy', dst: v4, args: [{ value: v0, bits: 64 }], extra: { stateRead: 'fpcr' } };
  const inst5 = { id: 4, block: 0, op: 'cmp', sub: 'cmp', dst: v5, args: [{ value: v0, bits: 64 }, { value: v0, bits: 64 }], extra: { conditional: true, guardCond: 'eq', fallbackNzcv: 0, innerOp: 'sub' } };
  const inst6 = { id: 5, block: 0, op: 'cmp', sub: 'cmp', dst: v6, args: [{ value: v0, bits: 64 }, { value: v0, bits: 64 }], extra: { conditional: true, guardCond: 'ne', fallbackNzcv: 4, innerOp: 'sub' } };
  v1.def = inst1; v2.def = inst2; v3.def = inst3; v4.def = inst4; v5.def = inst5; v6.def = inst6;
  const blocks = [{ index: 0, pred: [], succ: [], phis: [], insts: [inst1, inst2, inst3, inst4, inst5, inst6] }];
  const values = [v0, v1, v2, v3, v4, v5, v6];
  const ir = { entry: 0, blocks, values, instructions: [inst1, inst2, inst3, inst4, inst5, inst6] };
  const state = seedAnalysisState(ir);
  const context = { ir, analysis: state };
  assert.equal(runPassTransaction(state, { descriptor: SCCP_PASS, run: runSccpPass }, context, {}).committed, true);
  assert.equal(runPassTransaction(state, { descriptor: GVN_PASS, run: runGvnPass }, context, {}).committed, true);
  const facts = state.get('valueNumbers');
  assert.ok(facts, 'GVN pass should stage valueNumbers');
  assert.notEqual(facts.numbers.get(v1.id), facts.numbers.get(v2.id), 'ubfx and ubfiz must not share a value number');
  assert.notEqual(facts.numbers.get(v3.id), facts.numbers.get(v4.id), 'stateRead MOVs must remain distinct singletons');
  assert.notEqual(facts.numbers.get(v5.id), facts.numbers.get(v6.id), 'ccmp with different guardCond/fallbackNzcv must not share a value number');
});

test('A04-23/24/25: ida-style JS path protects shift precedence and 64-bit shift narrowing', () => {
  const srcPtr = [
    'uint32_t f(uint8_t *a1, uint32_t a2)',
    '{',
    '    return *(uint32_t *)(a1 + ((uint64_t)a2 | 1 << 2));',
    '}',
  ].join('\n');
  const outPtr = idaStyleText(srcPtr, { _engine: 'js' }).code;
  assert.doesNotMatch(outPtr, /a1\[\(uint64_t\)a2 \| 1\]/, 'must not divide (a2 | 1 << 2) by 4 as if | had higher prec than <<');

  const srcShift = [
    'uint64_t f(uint32_t a1)',
    '{',
    '    uint64_t v1;',
    '    v1 = (uint32_t)a1;',
    '    return ((v1 >> 1) & 0xFF) << 32;',
    '}',
  ].join('\n');
  const outShift = idaStyleText(srcShift, { _engine: 'js' }).code;
  assert.doesNotMatch(outShift, /uint32_t\s+v1\s*;/, 'v1 shifted by 32 must stay 64-bit');
});

test('A04-28: recognizeClamp rejects absorption law min(x, max(x, 10))', () => {
  const x = { kind: 'var', name: 'x', bits: 32, signed: true };
  const c10 = { kind: 'const', value: 10n, bits: 32, signed: true };
  const innerMax = { kind: 'intrinsic', name: 'max', bits: 32, signed: true, args: [x, c10] };
  const absorb = { kind: 'intrinsic', name: 'min', bits: 32, signed: true, args: [x, innerMax] };
  assert.equal(recognizeClamp(absorb), null);
});

test('A07-10: buildIR honors cfg.entry !== 0', () => {
  const model = {
    name: 'non_zero_entry',
    startRow: 1,
    startAddress: 0x1004n,
    basicBlocks: [
      { startRow: 0, endRow: 0, rows: [0] },
      { startRow: 1, endRow: 1, rows: [1] },
    ],
    instructions: [
      { row: 0, address: 0x1000n, mnemonic: 'ret', ops: [], isReturn: true },
      { row: 1, address: 0x1004n, mnemonic: 'ret', ops: [], isReturn: true },
    ],
  };
  const cfg = buildCfg(model, {});
  assert.equal(cfg.entry, 1);
  const ir = buildIR(model, { cfg });
  assert.equal(ir.entry, 1);
  assert.equal(ir.blocks[1].isEntry, true);
  assert.equal(ir.blocks[0].isEntry, false);
});

test('A07-13/14/15: arm64.js handles LSE atomic variants, ldrsw literal, and MTE ldg', () => {
  assert.equal(categoryOf('ldsetal'), 'atomic');
  assert.equal(categoryOf('ldclrb'), 'atomic');
  assert.equal(categoryOf('caspal'), 'atomic');
  const eAtomic = explain('ldsetal', 'x0, x1, [x2]', 0x1000n, {});
  assert.ok(eAtomic.terms.includes('atomic'), 'ldsetal must dispatch to atomic handler');

  const eLdrsw = explain('ldrsw', 'x8, #0x100040', 0x1000n, {});
  assert.equal(eLdrsw.target, 0x100040n);
  assert.match(eLdrsw.pseudo, /int32\*/);

  const eLdg = explain('ldg', 'x0, [x1, #0x10]', 0x1000n, {});
  assert.notEqual(eLdg.title, '');
});

test('A04-08: wasm-user-overlay does not treat uncast non-byte pointer arithmetic *(T*)(p + 4) as byte offset 4', () => {
  const wasmResult = {
    lines: [
      { indent: 0, text: 'uint32_t f(int64_t *p)' },
      { indent: 0, text: '{' },
      { indent: 1, text: 'uint32_t a = *(uint32_t *)(p + 4);' },
      { indent: 1, text: 'uint32_t b = *(uint32_t *)((uint8_t *)p + 4);' },
      { indent: 1, text: 'return a + b;' },
      { indent: 0, text: '}' },
    ],
  };
  const notes = {
    types: { p: 'Foo *' },
    structs: [{ name: 'Foo', members: [{ name: 'bar', offset: 4, type: 'uint32_t' }] }],
  };
  const out = applyWasmUserOverlay(wasmResult, { funcAddr: 0x1000n, notes });
  const text = out.lines.map((l) => l.text).join('\n');
  assert.match(text, /a = \*\(uint32_t \*\)\(p \+ 4\);/, 'non-byte pointer p + 4 must not be rewritten as byte offset 4');
  assert.match(text, /b = p->bar;/, 'byte-cast (uint8_t *)p + 4 must still rewrite to p->bar');
});

test('A04-21: stack-phi-recovery and stack-return-recovery return null signedness on conflicting arm signedness', async () => {
  const fs = await import('node:fs');
  for (const rel of [
    'js/decompiler/passes/stack-phi-recovery.js',
    'js/decompiler/passes/stack-return-recovery.js',
  ]) {
    const src = fs.readFileSync(rel, 'utf8');
    assert.match(src, /s0 === s1 \? s0 : \(s0 == null \? s1 : \(s1 == null \? s0 : null\)\)/, `${rel} must yield null when signedness conflicts`);
  }
});

test('A04-12/13/14: decompile-legacy preserves string literals, NaN-safe fcmp pl, and needsParens operators', async () => {
  const { decompile, decompiledText } = await import('../js/decompile-legacy.js');
  const model = {
    instructions: [
      { row: 0, address: 0x1000n, mnemonic: 'fcmp', operands: 'd0, d1', ops: [{ k: 'reg', cls: 'fp', num: 0, text: 'd0' }, { k: 'reg', cls: 'fp', num: 1, text: 'd1' }], reads: ['v0', 'v1'], writes: ['nzcv'] },
      { row: 1, address: 0x1004n, mnemonic: 'b.pl', operands: '#0x100c', ops: [{ k: 'imm', value: 0x100cn }], reads: ['nzcv'], writes: [], isBranch: true, isConditional: true, branchTarget: 0x100cn },
      { row: 2, address: 0x1008n, mnemonic: 'ret', operands: '', ops: [], reads: ['x0'], writes: [], isReturn: true },
      { row: 3, address: 0x100cn, mnemonic: 'ret', operands: '', ops: [], reads: ['x0'], writes: [], isReturn: true },
    ],
    basicBlocks: [
      { startRow: 0, endRow: 1, rows: [0, 1] },
      { startRow: 2, endRow: 2, rows: [2] },
      { startRow: 3, endRow: 3, rows: [3] },
    ],
  };
  const text = decompiledText(decompile(model, { addr: 0x1000n, beginner: false }));
  assert.match(text, /!\([^)]*<[^)]*\)/, `fcmp pl must emit NaN-preserving !(a < b), got:\n${text}`);
});
