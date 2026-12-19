import assert from 'node:assert/strict';
import test from 'node:test';

import { irFor } from '../js/ir-base.js';
import { withLightweightIdentity } from '../js/core/identity/index.js';
import { PassManager } from '../js/decompiler/passes/manager.js';
import { DEFAULT_RULES } from '../js/decompiler/rewrite/rules.js';
import { expr } from '../js/decompiler/ast/nodes.js';
import { createSemanticCfg, analyzeSemanticDominance } from '../js/semantics/cfg/index.js';
import { printExpression } from '../js/decompiler/pretty/c.js';
import { constantComparisons } from '../js/dataflow.js';
import { findIrConstantComparisons } from '../js/dataflow-ir-compare.js';
import { OP } from '../js/ir.js';
import { rangeOf, zeroExtendRange, signExtendRange, truncateRange } from '../js/decompiler/phase8/range.js';
import { buildValues, foldMagic, constNode, regNode, bin , render} from '../js/expr.js';
import { eliminateAvoidableGotos } from '../js/decompiler/goto-closure.js';
import { refineAppleSwiftDecompile } from '../js/decompiler/apple-arc-swift-pass.js';
import { buildCfg } from '../js/cfg.js';
import { buildSemanticModel } from '../js/blocks.js';
import { forwardSlice } from '../js/slice.js';

// T5-1: js/ir-base.js — irNullCache keys isolate lightweight mode from normal mode
test('T5-1: irFor isolates irNullCache between lightweight and normal identity modes', () => {
  // Build a model that fails IR construction in lightweight mode via a getter that throws only once
  let calls = 0;
  const model = {
    instructions: [
      { row: 0, address: 0x1000n, mnemonic: 'ret', ops: [] },
    ],
    get basicBlocks() {
      calls += 1;
      if (calls === 1) throw new Error('transient lightweight failure');
      return [{ startRow: 0, endRow: 0, rows: [0] }];
    },
  };
  const lw = withLightweightIdentity(() => irFor(model));
  assert.equal(lw, null);
  // In normal mode, irNullCache must NOT reuse the lightweight failure entry
  const normal = irFor(model);
  assert.notEqual(normal, null);
});

// T5-H1: js/decompiler/passes/manager.js — pollDeadline stays true on calls 2..64 after timeout
test('T5-H1: PassManager pollDeadline remains true on consecutive polls after deadline is exceeded', () => {
  let fakeNow = 0;
  const pollResults = [];
  const pm = new PassManager(
    [
      {
        name: 'probe-pass',
        required: true,
        run(state) {
          // Advance past deadline before first poll
          fakeNow = 500;
          for (let i = 0; i < 10; i++) {
            pollResults.push(state.opts.shouldAbort());
          }
        },
      },
    ],
    { timeBudgetMs: 100, clock: () => fakeNow },
  );
  pm.run({ opts: {} });
  assert.equal(pollResults.length, 10);
  assert.ok(pollResults.every((v) => v === true), `expected all polls true after timeout, got: ${JSON.stringify(pollResults)}`);
});

// T5-H2: js/decompiler/rewrite/rules.js — range-proven-compare fails closed on mismatched/truncating widths
test('T5-H2: range-proven-compare rejects right constant that truncates under left width', () => {
  const rule = DEFAULT_RULES.find((r) => r.name === 'range-proven-compare');
  assert.ok(rule, 'range-proven-compare rule must exist');

  // 32-bit unsigned x in [0, 10] compared against 64-bit 0x1_0000_0000n
  const left = expr.variable('x', 32, false);
  left.range = { min: 0n, max: 10n, bits: 32, signed: false };
  const wideConst = expr.constant(0x1_0000_0000n, 64, false);
  const cmpWide = expr.compare('lt', left, wideConst, false);
  assert.equal(rule.match(cmpWide), null, 'must fail closed instead of truncating 0x1_0000_0000n to 0n');

  // Valid in-range 32-bit comparison still folds
  const validConst = expr.constant(20n, 32, false);
  const cmpValid = expr.compare('lt', left, validConst, false);
  const matched = rule.match(cmpValid);
  assert.ok(matched && matched.value === 1, 'valid same-domain range comparison should still fold to 1');
});

// T5-H3: js/semantics/cfg/index.js — computeDominance uses null-prototype maps for __proto__ block IDs
test('T5-H3: computeDominance handles __proto__ and constructor block IDs without prototype pollution', () => {
  const cfg = createSemanticCfg({
    functionId: 'fn_test',
    entryBlockId: 'entry',
    blocks: [
      { id: 'entry', successors: [{ to: '__proto__', kind: 'branch' }] },
      { id: '__proto__', successors: [{ to: 'constructor', kind: 'branch' }] },
      { id: 'constructor', successors: [] },
    ],
  });
  const dom = analyzeSemanticDominance(cfg);
  assert.equal(Object.getPrototypeOf(dom.dominators), null);
  assert.equal(Object.getPrototypeOf(dom.immediateDominators), null);
  assert.equal(Object.getPrototypeOf(dom.dominanceFrontier), null);
  assert.ok(Object.hasOwn(dom.dominators, '__proto__'));
  assert.ok(Object.hasOwn(dom.immediateDominators, '__proto__'));
  assert.equal(dom.immediateDominators['__proto__'], 'entry');
  assert.equal(dom.immediateDominators.constructor, '__proto__');
  assert.deepEqual(dom.dominators['__proto__'], ['__proto__', 'entry']);
});

// T5-H4: js/decompiler/pretty/c.js — deep side-effect fail-closed, INT_MIN/-1 UB guard, lhs eval order, nested __div
test('T5-H4: pretty/c.js guards deep side effects, INT_MIN / -1, lhs side effects, and nested divisions', () => {
  // 1. Deep expression (> 64 levels) containing a call must NOT be dropped on div-by-0
  let deep = expr.call('side_effect_fn', [], 64);
  for (let i = 0; i < 70; i++) {
    deep = expr.unary('neg', deep, 64, true);
  }
  const divZeroDeep = printExpression(expr.binary('sdiv', deep, expr.constant(0n, 64, true), 64, true));
  assert.match(divZeroDeep, /side_effect_fn\(\)/, 'deep side-effecting dividend must not be elided on / 0');

  // 2. Constant -1 signed division guards INT64_MIN / -1
  const sx = expr.variable('sx', 64, true);
  const sdivNegOne = printExpression(expr.binary('sdiv', sx, expr.constant(-1n, 64, true), 64, true));
  assert.match(sdivNegOne, /INT64_MIN/, 'constant -1 sdiv must guard INT64_MIN');

  // 3. Dynamic signed division guards both == 0 and INT64_MIN && == -1
  const sy = expr.variable('sy', 64, true);
  const sdivDyn = printExpression(expr.binary('sdiv', sx, sy, 64, true));
  assert.match(sdivDyn, /== 0 \? 0 :/);
  assert.match(sdivDyn, /INT64_MIN/);

  // 4. Side-effecting dividend is evaluated before zero check
  const lhsCall = expr.call('lhs_fn', [], 64);
  const sdivLhsSideEffect = printExpression(expr.binary('sdiv', lhsCall, sy, 64, true));
  assert.match(sdivLhsSideEffect, /__lhs = .*lhs_fn\(\)/, 'side-effecting dividend must be hoisted to __lhs');

  // 5. Nested side-effecting divisions use unique temp names (__div outer, __div_1 inner)
  const innerCall = expr.call('inner_div', [], 64);
  const outerCall = expr.call('outer_div', [expr.binary('sdiv', sx, innerCall, 64, true)], 64);
  const nestedText = printExpression(expr.binary('sdiv', sx, outerCall, 64, true));
  assert.match(nestedText, /\b__div\b/, 'outermost temp variable remains __div');
  assert.match(nestedText, /\b__div_1\b/, 'nested division must use __div_1 to avoid shadowing __div');
});

// T5-M1 & T5-M2: js/dataflow.js & js/dataflow-ir-compare.js — precomputed IR reuse, cycle memo safety, depth cap
test('T5-M1/T5-M2: findIrConstantComparisons accepts precomputed IR, avoids cycle memo pollution, and caps depth', () => {
  // Construct a synthetic IR with a cyclic PHI and a deep MOV chain
  const c10 = { id: 1, const: 10n, bits: 64 };
  const phiA = { id: 2, bits: 64, def: null };
  const phiB = { id: 3, bits: 64, def: null };
  const varX = { id: 4, bits: 64, reg: 'x0', def: null };
  phiA.def = { id: 10, op: OP.PHI, args: [{ value: c10 }, { value: phiB }] };
  phiB.def = { id: 11, op: OP.PHI, args: [{ value: c10 }, { value: phiA }] };

  // Build a 200-deep MOV chain ending at constant 7n (exceeds MAX_COMPARE_WALK_DEPTH = 128)
  let cur = { id: 100, const: 7n, bits: 64 };
  for (let i = 1; i <= 200; i++) {
    const next = { id: 100 + i, bits: 64, def: null };
    next.def = { id: 1000 + i, op: OP.MOV, sub: 'copy', args: [{ value: cur }] };
    cur = next;
  }

  const cmpCycle = { id: 20, op: OP.CMP, row: 0, address: 0x1000n, bits: 64, args: [{ value: varX }, { value: phiA }] };
  const cmpDeep = { id: 21, op: OP.CMP, row: 1, address: 0x1004n, bits: 64, args: [{ value: varX }, { value: cur }] };
  const cmpDirect = { id: 22, op: OP.CMP, row: 2, address: 0x1008n, bits: 64, args: [{ value: varX }, { value: c10 }] };

  const ir = { instructions: [cmpCycle, cmpDeep, cmpDirect] };
  const model = {
    instructions: [
      { row: 0, address: 0x1000n, mnemonic: 'cmp', ops: [] },
      { row: 1, address: 0x1004n, mnemonic: 'cmp', ops: [] },
      { row: 2, address: 0x1008n, mnemonic: 'cmp', ops: [] },
    ],
  };

  // Must not throw RangeError on deep chain and must accept precomputed IR directly
  const out = findIrConstantComparisons(model, {}, ir);
  assert.equal(out.length, 1);
  assert.equal(out[0].row, 2);
  assert.equal(out[0].value, 10n);

  // Verify constantComparisons succeeds with non-empty opts and passes precomputed IR without double-building
  const realModel = buildSemanticModel([
    { row: 0, address: 0x1000n, mn: 'cmp', ops: 'x0, #0x2a' },
    { row: 1, address: 0x1004n, mn: 'ret', ops: '' },
  ]);
  let bbReads = 0;
  const origBB = realModel.basicBlocks;
  Object.defineProperty(realModel, 'basicBlocks', {
    configurable: true,
    enumerable: true,
    get() { bbReads += 1; return origBB; },
  });
  const outViaApi = constantComparisons(realModel, { allowUnscopedPropagated: true });
  assert.ok(outViaApi.some((c) => c.value === 42n), `expected constant 42n from constantComparisons, got values: ${outViaApi.map((c) => String(c.value)).join(', ')}`);
  assert.equal(bbReads, 1, `expected IR to be built once (reused in findIrConstantComparisons), but basicBlocks was read ${bbReads} times`);
});

// T5-M3: js/decompiler/phase8/range.js — unsupported toBits returns { range: null } instead of throwing
test('T5-M3: zeroExtendRange, signExtendRange, and truncateRange return range: null on unsupported widths', () => {
  const r32 = rangeOf(0n, 100n, 32);
  const z = zeroExtendRange(r32, 24);
  assert.equal(z.range, null);
  assert.equal(z.exact, false);

  const s = signExtendRange(r32, 48);
  assert.equal(s.range, null);
  assert.equal(s.exact, false);

  const t = truncateRange(r32, 0);
  assert.equal(t.range, null);
  assert.equal(t.exact, false);
});

// T5-M4: js/expr.js — unwrapShift refuses mixed shr/sar chains
test('sign-corrected 32-bit product with a negative magic constant recovers division', () => {
  const input = { k: 'un', op: 'sxt64', a: { k: 'un', op: 'sxt32', a: regNode('x0') } };
  const product = bin('mul', input, constNode(-0x66666667n), 64);
  const shift = bin('sar', product, constNode(34n), 64);
  const fix = bin('shr', product, constNode(63n), 64);
  const folded = foldMagic(bin('add', shift, fix, 32));
  assert.equal(folded.op, 'neg');
  assert.equal(folded.a.op, 'sdiv');
  assert.equal(folded.a.b.v, 10n);
  for (const n of [-0x80000000n, -11n, -10n, -9n, -1n, 0n, 1n, 9n, 10n, 11n, 0x7fffffffn]) {
    const m = -0x66666667n * n;
    assert.equal((m >> 34n) + (BigInt.asUintN(64, m) >> 63n), -(n / 10n));
  }
  const wide = bin('mul', input, constNode(-5726623062n), 64);
  const unproved = foldMagic(bin('add', bin('sar', wide, constNode(34n), 64),
    bin('shr', wide, constNode(63n), 64), 32));
  assert.equal(unproved.op, 'add');
});

test('post-shift sign correction retains signed division and logical shifts are unsigned', () => {
  const input = { k:'un', op:'sxt64', a:{ k:'un', op:'sxt32', a:regNode('x0') } };
  const p = bin('mul', input, constNode(0x66666667n), 64);
  const q = bin('sar', p, constNode(34n), 64);
  const folded = foldMagic(bin('add', q, bin('shr', q, constNode(63n), 64), 64));
  assert.equal(folded.op, 'sdiv');
  assert.equal(folded.b.v, 10n);
  const raw = bin('shr', regNode('x0'), constNode(63n), 64);
  assert.match(render(raw), /uint64_t/);
  for (const n of [-2147483648n, -11n, -10n, -1n, 0n, 1n, 2147483647n]) {
    const q = (n * 0x66666667n) >> 34n;
    assert.equal(q + (BigInt.asUintN(64, q) >> 63n), n / 10n);
  }
});

test('integer signed operations cast complete logical-shift operands at the architectural width', () => {
  const a = regNode('x0'), b = regNode('x1');
  for (const bits of [32, 64]) {
    const q = bin('shr', b, constNode(1n), bits);
    for (const op of ['sdiv', 'srem', 'smod']) {
      const rendered = render(bin(op, a, q, bits));
      assert.ok(rendered.includes('(int' + bits + '_t)(x0)'), rendered);
      assert.ok(rendered.includes('(int' + bits + '_t)((uint' + bits + '_t)(x1) >> 1)'), rendered);
    }
    const comparison = render({ k:'sel', cc:'lt', cmp:{ op:'cmp', bits, a, b:q },
      a:constNode(1n), b:constNode(0n) });
    assert.ok(comparison.includes('(int' + bits + '_t)(x0) < (int' + bits + '_t)((uint' + bits + '_t)(x1) >> 1)'), comparison);
    assert.equal(BigInt.asIntN(bits, -8n) / BigInt.asIntN(bits, BigInt.asUintN(bits, 4n) >> 1n), -4n);
  }
});

test('left shifts and small-shift multiplication keep modular unsigned C operands', () => {
  const input = regNode('x0');
  for (const bits of [32, 64]) {
    const logical = bin('shr', input, constNode(1n), bits);
    const signed = bin('sar', logical, constNode(1n), bits);
    const large = bin('shl', signed, constNode(BigInt(bits - 1)), bits);
    const small = bin('shl', signed, constNode(1n), bits);
    assert.equal(large.op, 'shl');
    assert.equal(small.op, 'mul');
    for (const expression of [large, small]) {
      assert.ok(render(expression).startsWith('(uint' + bits + '_t)('), render(expression));
    }
    assert.equal(BigInt.asUintN(bits, 2n << BigInt(bits - 1)), 0n);
    const divide = bin('sdiv', input, constNode(2n), bits);
    assert.ok(render(bin('shl', divide, constNode(1n), bits)).startsWith('(uint' + bits + '_t)('));
    const add = bin('add', divide, constNode(1n), bits);
    assert.ok(render(add).startsWith('(uint' + bits + '_t)('), render(add));
  }
});

test('negative magic: exact factors, mixed shifts and repeated sign additions retain their semantics', () => {
  const input = { k: 'un', op: 'sxt64', a: { k: 'un', op: 'sxt32', a: regNode('x0') } };
  const exact = bin('mul', input, constNode(-0x40000000n), 64);
  const sign = p => bin('shr', p, constNode(63n), 64);
  const exactAdd = foldMagic(bin('add', bin('sar', exact, constNode(32n), 64), sign(exact), 64));
  assert.equal(exactAdd.op, 'add');
  const p = bin('mul', input, constNode(-0x66666667n), 64);
  const mixed = bin('sar', bin('shr', p, constNode(32n), 64), constNode(2n), 64);
  assert.equal(foldMagic(bin('add', mixed, sign(p), 64)).op, 'add');
  const first = foldMagic(bin('add', bin('sar', p, constNode(34n), 64), sign(p), 64));
  assert.equal(first.op, 'neg');
  const twice = foldMagic(bin('add', first, sign(p), 64));
  assert.equal(twice.op, 'add');
  assert.equal(twice.a.op === 'neg' || twice.b.op === 'neg', true);
});

test('negative high-half multiplier with add-self retains the signed /7 correction across instructions', () => {
  const x = num => ({ k:'reg', cls:'gp', num, bits:64 });
  const imm = value => ({ k:'imm', value });
  const instructions = [
    ['mov', [x(9), imm(BigInt.asIntN(64, 0x924924924924924An))]],
    ['smulh', [x(8), x(0), x(9)]],
    ['add', [x(8), x(8), x(0)]],
    ['asr', [x(10), x(8), imm(2n)]],
    ['lsr', [x(11), x(8), imm(63n)]],
    ['add', [x(0), x(10), x(11)]],
    ['add', [x(0), x(0), x(11)]],
  ].map(([mnemonic, ops], row) => ({
    mnemonic, ops, row, address:0x1000n + 4n * BigInt(row),
    reads:ops.slice(1).filter(o => o.k === 'reg').map(o => 'x' + o.num),
    writes:['x' + ops[0].num],
  }));
  const graph = buildValues({ instructions, calls:[] });
  assert.equal(graph.defAt(3, 'x10').op, 'sar');
  const result = graph.defAt(5, 'x0');
  assert.equal(result.op, 'sdiv');
  assert.equal(result.b.v, 7n);
  assert.equal(graph.defAt(6, 'x0').op, 'add');
  const input = regNode('x0');
  const product = bin('add', bin('smulh', input, constNode(BigInt.asIntN(64, 0x924924924924924An)), 64), input, 64);
  const sign = bin('shr', product, constNode(63n), 64);
  assert.equal(foldMagic(bin('add', bin('sdiv', input, constNode(7n), 64), sign, 64)).op, 'add');
  const magic = BigInt.asIntN(64, 0x924924924924924An);
  for (const n of [-(1n << 63n), -15n, -7n, -1n, 0n, 1n, 7n, 15n, (1n << 63n) - 1n]) {
    const t = ((n * magic) >> 64n) + n;
    assert.equal((t >> 2n) + (BigInt.asUintN(64, t) >> 63n), n / 7n);
  }
});

test('T5-M4: foldMagic does not merge mixed shr/sar shift chains into a single magic division', () => {
  // Construct `( (x * 0x51eb851f) >> 32 ) >>> 5` (mixed sar + shr)
  const x = regNode('w0', 0);
  const magic = constNode(0x51eb851fn);
  const prod = bin('mul', x, magic, 64);
  const innerSar = bin('sar', prod, constNode(32n), 64);
  const outerShr = bin('shr', innerSar, constNode(5n), 64);
  const folded = foldMagic(outerShr);
  assert.notEqual(folded.op, 'udiv', 'mixed sar+shr must not be folded into udiv');
  assert.notEqual(folded.op, 'sdiv', 'mixed sar+shr must not be folded into sdiv');
});

// T5-M5: js/decompiler/goto-closure.js — stripNonCode ignores braces inside char literals and // comments
test('T5-M5: eliminateAvoidableGotos does not get confused by braces in char literals or // comments', () => {
  const result = {
    semantic: true,
    ir: { blocks: [], instructions: [], values: [], loops: [] },
    lines: [
      { kind: 'sig', indent: 0, text: 'void f(int c)', row: 0, addr: 0x100n },
      { kind: 'ctrl', indent: 0, text: '{', row: 0, addr: 0x100n },
      { kind: 'stmt', indent: 1, text: "if (c == '{') goto loc_200;", row: 1, addr: 0x104n },
      { kind: 'stmt', indent: 1, text: 'x = 1; // comment with {', row: 2, addr: 0x108n },
      { kind: 'stmt', indent: 1, text: 'goto loc_200;', row: 3, addr: 0x10Cn },
      { kind: 'label', indent: 1, text: 'loc_200:', row: 4, addr: 0x200n },
      { kind: 'stmt', indent: 1, text: 'return;', row: 4, addr: 0x200n },
      { kind: 'ctrl', indent: 0, text: '}', row: 5, addr: 0x204n },
    ],
    warnings: [],
  };
  const out = eliminateAvoidableGotos(result, {});
  const text = out.pseudocode ?? out.lines.map((l) => l.text).join('\n');
  // The fallthrough `goto loc_200;` right before `loc_200:` should still be eliminated cleanly
  assert.match(text, /x = 1; \/\/ comment with \{/);
  assert.match(text, /return;/);
});

// T5-M6: js/decompiler/apple-arc-swift-pass.js — splitTopLevelArgs comment skipping & label-before-} guard
test('T5-M6: refineAppleSwiftDecompile ignores commas in block comments and preserves valid C after labels before }', () => {
  // 1. Comma inside block comment in objc_msgSend arguments
  const msgLine = 'objc_msgSend(self, "setA:b:", /* x, y */ arg1, arg2);';
  const msgRes = refineAppleSwiftDecompile(msgLine);
  assert.match(msgRes.code, /\[self setA:.*arg1 b:arg2\]/, `unexpected rewrite: ${msgRes.code}`);

  // 2. Label immediately followed by objc_release(x); before }
  const labeled = [
    'void f(id x) {',
    '  if (!x) goto loc_100;',
    '  work(x);',
    'loc_100:',
    '  objc_release(x);',
    '}',
  ].join('\n');
  const lblRes = refineAppleSwiftDecompile(labeled);
  assert.doesNotMatch(lblRes.code, /loc_100:\s*\n\s*\}/, 'must not leave bare label directly before }');
  assert.match(lblRes.code, /loc_100:\s*\n\s*;/, 'should emit empty statement `;` to keep valid C99/C11');

  // 3. Incremental single-line call mode (used by clean-view.js): preserves statement after label fail-closed
  let state = { inBlockComment: false, prevLineBracelessCtrl: false };
  const r1 = refineAppleSwiftDecompile('loc_200:', { state });
  state = r1.state;
  const r2 = refineAppleSwiftDecompile('  objc_release(x);', { state });
  assert.equal(r2.stats.arcLinesRemoved, 0, 'single-line mode after label must not drop ARC line blindly');
});

// T5-L1: js/cfg.js — blockAtRow uses blockPrefixMaxEnd for nested/overlapping intervals
test('T5-L1: buildCfg resolves row inside outer overlapping block using blockPrefixMaxEnd', () => {
  const instructions = [];
  for (let r = 0; r <= 75; r++) {
    instructions.push({ row: r, address: BigInt(0x1000 + r * 4), mnemonic: 'nop', ops: [] });
  }
  const model = {
    startRow: 70,
    instructions,
    basicBlocks: [
      { startRow: 0, endRow: 100, rows: [0, 70] },
      { startRow: 10, endRow: 20, rows: [10] },
      { startRow: 30, endRow: 40, rows: [30] },
      { startRow: 50, endRow: 60, rows: [50] },
    ],
  };
  const cfg = buildCfg(model);
  assert.equal(cfg.entry, 0, 'row 70 must resolve to enclosing block 0 rather than -1');
});

// T5-L2: js/slice.js — forwardSlice bounds memoryNodeContainsStore traversal and propagates truncated
test('T5-L2: forwardSlice respects memoryNodeLimit/memoryEdgeLimit and sets truncated when exceeded', () => {
  const storeInst = { id: 1, op: OP.STORE, block: 0, row: 0, loc: { key: 'stack:0' }, dst: null, args: [] };
  // Build a chain of 20 MemorySSA phi nodes above storeInst
  let mem = { kind: 'store', inst: storeInst };
  for (let i = 0; i < 20; i++) {
    mem = { kind: 'phi', incoming: [{ node: mem }] };
  }
  const loadInst = { id: 2, op: OP.LOAD, block: 1, row: 10, loc: { key: 'stack:0' }, memUse: mem, dst: { id: 9, uses: [] } };
  const ir = { instructions: [storeInst, loadInst] };

  const bounded = forwardSlice(ir, storeInst, { memoryNodeLimit: 3, memoryEdgeLimit: 3 });
  assert.equal(bounded.truncated, true, 'exceeding memoryNodeLimit must mark slice as truncated');

  const full = forwardSlice(ir, storeInst, { memoryNodeLimit: 100, memoryEdgeLimit: 100 });
  assert.equal(full.truncated, false);
  assert.ok(full.instructions.some((inst) => inst.id === 2), 'load should be reached when within budget');
});

test('T5-H2 (extra): range-proven-compare normalizes proved same-width bits but rejects an unspecified width', () => {
  const x32u = expr.variable('x', 32, false);
  x32u.range = { min: 1n, max: 10n, bits: 32, signed: false };
  const x32s = expr.variable('y', 32, true);
  x32s.range = { min: -10n, max: 10n, bits: 32, signed: true };
  const rule = DEFAULT_RULES.find((r) => r.name === 'range-proven-compare');
  assert.ok(rule);
  // A proved same-width literal supplies a bit pattern, not an unbounded integer.
  const wrappedZero = rule.match(expr.compare('eq', x32u, expr.constant(0x1_0000_0000n, 32, false), false));
  assert.equal(wrappedZero?.constant, '0');
  assert.equal(wrappedZero?.value, 0, '1..10 never equals the wrapped zero');
  assert.equal(rule.match(expr.compare('eq', x32u, { kind: 'const', value: 0x1_0000_0000n }, false)), null);

  // The ordering is signed even though the operand's storage type is unsigned.
  const signedMinimum = rule.match(expr.compare('lt', x32s, expr.constant(0x8000_0000n, 32, false), true));
  assert.equal(signedMinimum?.constant, '-2147483648');
  assert.equal(signedMinimum?.value, 0, '-10..10 is never below the signed minimum');
});

test('T5-L2 (extra): forwardSlice breaks outer while loop immediately when maxEdges is exceeded on branching phi graph', () => {
  const storeInst = { id: 1, op: OP.STORE, block: 0, row: 0, loc: { key: 'stack:0' }, dst: null, args: [] };
  const leafStore = { kind: 'store', inst: storeInst };
  const leafOther = { kind: 'store', inst: { id: 99, op: OP.STORE, block: 0, row: 1, loc: { key: 'stack:8' }, dst: null, args: [] } };
  const child1 = { kind: 'phi', incoming: [{ node: leafOther }, { node: leafOther }] };
  const child2 = { kind: 'phi', incoming: [{ node: leafStore }, { node: leafOther }] };
  const rootPhi = { kind: 'phi', incoming: [{ node: child1 }, { node: child2 }] };
  const loadInst = { id: 2, op: OP.LOAD, block: 1, row: 2, loc: { key: 'stack:0' }, memUse: rootPhi, dst: { id: 9, uses: [] } };
  const ir = { instructions: [storeInst, loadInst] };
  const res = forwardSlice(ir, storeInst, { memoryNodeLimit: 100, memoryEdgeLimit: 1 });
  assert.equal(res.truncated, true);
  assert.equal(res.instructions.some((inst) => inst.id === 2), false, 'must stop immediately after maxEdges=1 without expanding queued branches');
});
