import assert from 'node:assert/strict';
import test from 'node:test';

import '../js/words.js';
import { buildSemanticModel } from '../js/blocks.js';
import { buildValues, diagnoseDirectSignedDivision, render } from '../js/expr.js';
import { decompile as decompileMain, decompiledText as mainText } from '../js/decompile-base.js';
import { decompile as decompileLegacy, decompiledText } from '../js/decompile-legacy.js';

function modelOf(lines) {
  const base = 0x100000n;
  const raw = lines.map((t, row) => {
    const i = t.indexOf(' ');
    return { row, address: base + BigInt(row * 4), mn: i < 0 ? t : t.slice(0, i), ops: i < 0 ? '' : t.slice(i + 1) };
  });
  const rowByAddr = new Map(raw.map((r) => [r.address.toString(), r.row]));
  return buildSemanticModel(raw, {
    startRow: 0,
    endRow: raw.length - 1,
    rowOfAddress: (a) => rowByAddr.get(BigInt(a).toString()) ?? null,
    addrOfRow: (row) => raw[row]?.address ?? null,
    symbolFor: () => null,
    name: 'magic_div_test',
  });
}

const SMULH_1000 = [
  'sxtw x8, w26',
  'mul x8, x23, x8',
  'mov x9, #0xf7cf',
  'movk x9, #0xe353, lsl #16',
  'movk x9, #0x9ba5, lsl #32',
  'movk x9, #0x20c4, lsl #48',
  'smulh x23, x8, x9',
];

test('sign fix does not fold after a W write destroys the captured X dividend', () => {
  const model = modelOf([...SMULH_1000, 'mov w8, w17', 'asr x26, x23, #7', 'add x0, x26, x23, lsr #63', 'ret']);
  const text = render(buildValues(model).defs.get(9).x0);
  assert.doesNotMatch(text, /\/ 1000\b/, text);
});

test('SMULH can recover a quotient from a surviving full-width dividend snapshot', () => {
  const model = modelOf([
    'sxtw x8, w26', 'mul x8, x23, x8',
    'mov x9, #0x286c', 'movk x9, #0xa1af, lsl #16',
    'movk x9, #0x86bc, lsl #32', 'movk x9, #0x1af2, lsl #48',
    'smulh x23, x8, x9', 'asr x26, x23, #1', 'add x0, x26, x23, lsr #63', 'ret',
  ]);
  const out = buildValues(model).defs.get(8).x0;
  const text = render(out);
  assert.match(text, /\bx8\b.*\/ 19\b/, text);
  assert.doesNotMatch(text, /\bx(?:23|26)\b/, 'do not reread either stale input: ' + text);
  // Independent signed-64 arithmetic oracle for the instruction sequence.
  const limit = 1n << 63n;
  const magics = [
    [0x1af286bca1af286cn, 1n, 19n],
    // This valid magic's rounding error reaches the conservative bound.
    [0x2aaaaaaaaaaaaaabn, 1n, 12n],
  ];
  let seed = 17n;
  const dividends = [-limit, -limit + 1n, -20n, -19n, -18n, 0n, 18n, 19n, 20n, limit - 1n];
  for (let i = 0; i < 1024; ++i) {
    seed = BigInt.asIntN(64, seed * 6364136223846793005n + 1442695040888963407n);
    dividends.push(seed);
  }
  for (const [M, shift, divisor] of magics) {
    const boundaries = [-limit, -limit + 1n, limit - 1n];
    for (const x of boundaries)
      dividends.push(x / divisor * divisor - 1n, x / divisor * divisor, x / divisor * divisor + 1n);
    for (const x of dividends) {
      if (x < -limit || x >= limit) continue;
      const hi = x * M >> 64n;
      assert.equal((hi >> shift) + (BigInt.asUintN(64, hi) >> 63n), x / divisor);
    }
  }
});

test('a high-half unsigned approximation is not made reachable by a signed snapshot', () => {
  const model = modelOf([
    'mul x8, x23, x26',
    'mov x9, #0x6667', 'movk x9, #0x6666, lsl #16',
    'movk x9, #0x6666, lsl #32', 'movk x9, #0x6666, lsl #48',
    'umulh x23, x8, x9', 'mov x26, #123', 'lsr x0, x23, #1', 'ret',
  ]);
  const text = render(buildValues(model).defs.get(7).x0);
  assert.doesNotMatch(text, /\/.*\b5\b/, text);
  assert.match(text, />> 1\b/, text);
  const n = (1n << 64n) - 2n;
  assert.notEqual((n * 0x6666666666666667n) >> 65n, n / 5n);
});

test('a signed multiply-high snapshot cannot enable an unproved add-self quotient', () => {
  const model = modelOf([
    'mul x8, x23, x26', 'mov x9, #0x8000000000000000',
    'smulh x23, x8, x9', 'mov x26, #123', 'add x25, x23, x8',
    'asr x27, x25, #1', 'add x0, x27, x25, lsr #63', 'ret',
  ]);
  const text = render(buildValues(model).defs.get(6).x0);
  assert.doesNotMatch(text, /\/ 4\b/, text);
  assert.match(text, />> 1\b/, text);
  const n = -4n, hi = BigInt.asIntN(64, (n * -(1n << 63n)) >> 64n);
  const adjusted = BigInt.asIntN(64, hi + n);
  assert.equal((adjusted >> 1n) + (BigInt.asUintN(64, adjusted) >> 63n), 0n);
  assert.notEqual(0n, n / 4n);
});

test('sign fix does not fold a sign bit read from a 32-bit copy', () => {
  // mov w24, w23 zeroes bit 63, so `x24 lsr #63` is always 0 and is not a sign correction.
  const model = modelOf([...SMULH_1000, 'mov w24, w23', 'asr x26, x23, #7', 'add x0, x26, x24, lsr #63', 'ret']);
  const text = render(buildValues(model).defs.get(9).x0);
  assert.doesNotMatch(text, /\/ 1000\b/, text);
});

test('a magic division cut for size still counts as a written divisor', () => {
  // Rows 14-17 fold to a /1000 that is too large to keep inline.
  const lines = [
    'mov w11, #0xc', 'sub w8, w11, w24', 'mov w9, #0xaaab', 'movk w9, #0x2aaa, lsl #16',
    'smull x9, w8, w9', 'lsr x10, x9, #63', 'lsr x9, x9, #33', 'add w9, w9, w10',
    'msub w8, w9, w11, w8', 'add w8, w8, w8, lsl #2', 'lsl w9, w8, #1', 'mul w9, w9, w21',
    'mov w10, #0x4dd3', 'movk w10, #0x1062, lsl #16', 'smull x9, w9, w10',
    'lsr x10, x9, #63', 'asr x9, x9, #38', 'add w9, w9, w10',
  ];
  const model = modelOf(lines);
  const made = buildValues(model).defs.get(17).x9;
  assert.ok(made, 'row 17 defines x9');
  const def = made.k === 'reg' ? made.cutDef : made;
  assert.ok(def, 'a cut definition keeps its expression');
  assert.match(render(def), /\/ 1000\b/, render(def));
});

test('a 32-bit sign fix folds when the W-register shift was cut for size', () => {
  // Eight adds make the `asr w9` definition too large, so it is cut and keeps uxt32 outside.
  const pre = Array.from({ length: 8 }, (_, i) => `add w8, w8, w${1 + (i % 7)}`);
  const model = modelOf([
    ...pre,
    'mov w10, #0x4dd3', 'movk w10, #0x1062, lsl #16', 'smull x9, w8, w10',
    'lsr x10, x9, #63', 'lsr x9, x9, #32', 'asr w9, w9, #6', 'add w0, w9, w10', 'ret',
  ]);
  const vg = buildValues(model);
  const asr = vg.defs.get(13).x9;
  assert.ok(asr.k === 'reg' && asr.cutDef, 'the asr definition is cut for size');
  const out = vg.defs.get(14).x0;
  const text = render(out.k === 'reg' && out.cutDef ? out.cutDef : out);
  assert.match(text, /\/ 1000\b/, text);
});

test('an exact power-of-two product is not read as a signed division', () => {
  // 0x40000000 with total shift 33: for w8 = -8 the code gives 0, but w8 / 8 is -1.
  for (const n of [0, 8]) {
    const pre = Array.from({ length: n }, (_, i) => `add w8, w8, w${1 + (i % 7)}`);
    const model = modelOf([
      ...pre,
      'mov w10, #0x40000000', 'smull x9, w8, w10',
      'lsr x10, x9, #63', 'lsr x9, x9, #32', 'asr w9, w9, #1', 'add w0, w9, w10', 'ret',
    ]);
    const out = buildValues(model).defs.get(n + 5).x0;
    const text = render(out.k === 'reg' && out.cutDef ? out.cutDef : out);
    assert.doesNotMatch(text, /\/ 8\b/, `adds=${n}: ${text}`);
  }
});

test('a signed /12 whose rounding error reaches the bound still folds', () => {
  // 32-bit: 0x2AAAAAAB * 12 = 2^33 + 4, so delta * 2^31 == 2^33.
  const m32 = modelOf([
    'mov w10, #0xaaab', 'movk w10, #0x2aaa, lsl #16', 'smull x9, w0, w10',
    'lsr x10, x9, #63', 'asr x9, x9, #33', 'add w0, w9, w10', 'ret',
  ]);
  const t32 = render(buildValues(m32).defs.get(5).x0);
  assert.match(t32, /\/ 12\b/, t32);
  // 64-bit: smulh by 0x2AAAAAAAAAAAAAAB then asr #1.
  const m64 = modelOf([
    'mov x10, #0xaaab', 'movk x10, #0xaaaa, lsl #16', 'movk x10, #0xaaaa, lsl #32', 'movk x10, #0x2aaa, lsl #48',
    'smulh x9, x0, x10', 'asr x8, x9, #1', 'add x0, x8, x9, lsr #63', 'ret',
  ]);
  const t64 = render(buildValues(m64).defs.get(6).x0);
  assert.match(t64, /\/ 12\b/, t64);
});

test('an unsigned or wide product with the bound-equal magic is not a signed /12', () => {
  // UMULL: for w0 = 0x80000003 the code gives 178956971, but a signed /12 gives 178956970.
  const umull = modelOf([
    'mov w10, #0xaaab', 'movk w10, #0x2aaa, lsl #16', 'umull x9, w0, w10',
    'lsr x10, x9, #63', 'asr x9, x9, #33', 'add w0, w9, w10', 'ret',
  ]);
  const t1 = render(buildValues(umull).defs.get(5).x0);
  assert.doesNotMatch(t1, /\/ 12\b/, t1);
  // UMULH with the 64-bit magic.
  const umulh = modelOf([
    'mov x10, #0xaaab', 'movk x10, #0xaaaa, lsl #16', 'movk x10, #0xaaaa, lsl #32', 'movk x10, #0x2aaa, lsl #48',
    'umulh x9, x0, x10', 'asr x8, x9, #1', 'add x0, x8, x9, lsr #63', 'ret',
  ]);
  const t2 = render(buildValues(umulh).defs.get(6).x0);
  assert.doesNotMatch(t2, /\/ 12\b/, t2);
});

test('a split LSR X/ASR W shift folds only under a 32-bit add', () => {
  const seq = (add) => modelOf([
    'mov w10, #0xaaab', 'movk w10, #0x2aaa, lsl #16', 'smull x9, w0, w10',
    'lsr x10, x9, #63', 'lsr x9, x9, #32', 'asr w9, w9, #1', add, 'ret',
  ]);
  const w = render(buildValues(seq('add w0, w9, w10')).defs.get(6).x0);
  assert.match(w, /\/ 12\b/, w);
  // ADD X reads the zero-extended ASR W result: for -1 it gives 2^32, not -1 / 12.
  const x = render(buildValues(seq('add x0, x9, x10')).defs.get(6).x0);
  assert.doesNotMatch(x, /\/ 12\b/, x);
});

// The source pointer chain remains expressible after the product register is reused.
test('signed magic division survives reuse of an already captured memory base', () => {
  const model = modelOf([
    'mov w27, #0x6667', 'movk w27, #0x6666, lsl #16',
    'ldr x8, [x22]', 'ldr x8, [x8, x23, lsl #3]',
    'ldr w9, [x20, x24]', 'ldr w8, [x8]', 'sub w8, w8, w9',
    'smull x8, w8, w27', 'lsr x9, x8, #63', 'asr x8, x8, #34',
    'add w28, w8, w9', 'ret',
  ]);
  const out = buildValues(model).defs.get(10).x28;
  assert.match(render(out), /\/ 10\b/, render(out));
});

test('an uncaptured memory base overwritten between load and use still evicts its expression', () => {
  const model = modelOf([
    'ldr w8, [x22]', 'mov x22, x23', 'add w0, w8, #1', 'ret',
  ]);
  const out = render(buildValues(model).defs.get(2).x0);
  assert.doesNotMatch(out, /\*\(/, out);
  assert.match(out, /\bx8\b/, out);
});

// The legacy renderer must still materialize a load before a raw asm operand's
// physical register name is reused, even though the analytical graph is immutable.
test('legacy rendering snapshots the load before an opaque input register is reused', () => {
  const model = modelOf([
    'add x8, x0, #8', 'crc32x w10, w1, x8', 'ldr w9, [x8]',
    'add x8, x0, #16', 'crc32x w10, w10, x8', 'add w0, w9, w10', 'ret',
  ]);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'capture_test' }));
  const initial = code.indexOf('x8 = a1 + 8;');
  const load = code.indexOf('x9 = *(uint32 *)(x8);');
  const reused = code.indexOf('x8 = a1 + 16;');
  assert.ok(initial >= 0 && load > initial && reused > load, code);
  assert.doesNotMatch(code.slice(reused), /\*\(uint32 \*\)\(x8\)/, code);
});

test('captured call-derived memory base survives split-shift sign correction', () => {
  const model = modelOf([
    'bl #0x1001181e0', 'mov w24, #0xc', 'smaddl x8, w20, w24, x0',
    'ldr w8, [x8, #0x24]', 'mov w9, #-0xa', 'neg w8, w8',
    'madd w8, w19, w9, w8', 'add w8, w8, #0x64', 'mul w8, w8, w25',
    'mov w9, #0x851f', 'movk w9, #0x51eb, lsl #16', 'smull x8, w8, w9',
    'lsr x9, x8, #32', 'lsr x8, x8, #63', 'add w0, w8, w9, asr #5', 'ret',
  ]);
  const out = buildValues(model).defs.get(14).x0;
  assert.match(render(out), /\/ 100\b/, render(out));
});

test('positive signed magic with an explicit add-self keeps its addition', () => {
  const model = modelOf([
    'mul x8, x23, x26',
    'mov x9, #0x286c', 'movk x9, #0xa1af, lsl #16',
    'movk x9, #0x86bc, lsl #32', 'movk x9, #0x1af2, lsl #48',
    'smulh x23, x8, x9', 'add x23, x23, x8',
    'asr x26, x23, #1', 'add x0, x26, x23, lsr #63', 'ret',
  ]);
  const text = render(buildValues(model).defs.get(8).x0);
  assert.doesNotMatch(text, /\/ 19\b/, text);
  assert.match(text, />> 1\b/, text);
});

test('a truncated add-self value is not the saved signed full-width dividend', () => {
  const model = modelOf([
    'mul x8, x23, x26',
    'mov x9, #0x924a', 'movk x9, #0x2492, lsl #16',
    'movk x9, #0x4924, lsl #32', 'movk x9, #0x9249, lsl #48',
    'smulh x23, x8, x9', 'add x23, x23, w8, uxtw',
    'asr x26, x23, #2', 'add x0, x26, x23, lsr #63', 'ret',
  ]);
  const text = render(buildValues(model).defs.get(8).x0);
  assert.doesNotMatch(text, /\/ 7\b/, text);
  assert.match(text, />> 2\b/, text);
});

test('legacy high-multiply use keeps a copied memory value at one load', () => {
  const model = modelOf([
    'ldr x8, [x23]', 'mov x10, x8',
    'mov x9, #0x286c', 'movk x9, #0xa1af, lsl #16',
    'movk x9, #0x86bc, lsl #32', 'movk x9, #0x1af2, lsl #48',
    'smulh x23, x8, x9', 'asr x26, x23, #1', 'add x0, x26, x23, lsr #63', 'ret',
  ]);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'read_once_test' }));
  // Model a read with side effects only by counting evaluations of the load.
  assert.equal([...code.matchAll(/\*\s*\(uint64\s*\*\)/g)].length, 1, code);
});

const SIGNED_19 = [
  'mov x9, #0x286c', 'movk x9, #0xa1af, lsl #16',
  'movk x9, #0x86bc, lsl #32', 'movk x9, #0x1af2, lsl #48',
];

test('stored high product and quotient share the original loaded dividend', () => {
  const model = modelOf([
    'ldr x10, [x0]', 'add x8, x10, x23', ...SIGNED_19,
    'smulh x23, x8, x9', 'asr x26, x23, #1', 'add x12, x26, x23, lsr #63',
    'str x23, [x1]', 'str x23, [x2]', 'mov x0, x12', 'ret',
  ]);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'loaded_dividend_test' }));
  const load = code.indexOf('*(uint64 *)(a1)');
  const capture = code.search(/^\s*x8 = .*x23;/m);
  const high = code.indexOf('x23 = smulh(x8,');
  const quotient = code.indexOf('return (int64_t)(x8) / 19;');
  assert.ok(load >= 0 && capture >= 0 && high > load && high > capture && quotient > high, code);
  assert.equal([...code.matchAll(/\*\(uint64 \*\)\(a1\)/g)].length, 1, code);
  assert.equal([...code.matchAll(/= x23;/g)].length, 2, code);
  assert.equal((19n + 19n) / 19n, 2n);
});

test('a direct load used beside its high product retains its original assignment', () => {
  const model = modelOf([
    'ldr x8, [x23]', ...SIGNED_19, 'smulh x23, x8, x9', 'add x0, x23, x8', 'ret',
  ]);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'direct_load_test' }));
  const load = code.indexOf('x8 = *(uint64 *)(x23);');
  const use = code.indexOf('return smulh(x8,');
  assert.ok(load >= 0 && use > load, code);
  assert.match(code, /return smulh\(x8, [^)]+\) \+ x8;/, code);
  assert.equal([...code.matchAll(/\*\s*\(uint64\s*\*\)/g)].length, 1, code);
});

test('a call-derived quotient consumes one original call result before overwriting its other input', () => {
  const model = modelOf([
    'bl #0x100080', 'str x26, [x25]', 'add x8, x0, x23', ...SIGNED_19,
    'smulh x23, x8, x9', 'asr x26, x23, #1', 'add x12, x26, x23, lsr #63',
    'str x23, [x1]', 'str x23, [x2]', 'mov x0, x12', 'ret',
  ]);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'call_dividend_test' }));
  const call = code.indexOf('sub_100080()');
  const barrier = code.indexOf('*(uint64 *)(x25) = x26;');
  const capture = code.indexOf('x8 = x0_1 + x23;');
  const high = code.indexOf('x23 = smulh(x8,');
  const quotient = code.indexOf('return (int64_t)(x8) / 19;');
  assert.ok(call >= 0 && barrier > call && capture > barrier && high > capture && quotient > high, code);
  assert.equal([...code.matchAll(/sub_100080\(/g)].length, 1, code);
});

test('a sealed prior load stays before an intervening store and still shares the quotient', () => {
  const model = modelOf([
    'ldr x10, [x0]', 'str x26, [x0]', 'add x8, x10, x23', ...SIGNED_19,
    'smulh x23, x8, x9', 'asr x26, x23, #1', 'add x12, x26, x23, lsr #63',
    'str x23, [x1]', 'str x23, [x2]', 'mov x0, x12', 'ret',
  ]);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'load_before_store_test' }));
  const load = code.indexOf('x10 = *(uint64 *)(a1);');
  const barrier = code.indexOf('*(uint64 *)(a1) = x26;');
  const capture = code.indexOf('x8 = x10 + x23;');
  const high = code.indexOf('x23 = smulh(x8,');
  const quotient = code.indexOf('return (int64_t)(x8) / 19;');
  assert.ok(load >= 0 && barrier > load && capture > barrier && high > capture && quotient > high, code);
  assert.equal([...code.matchAll(/= \*\(uint64 \*\)\(a1\)/g)].length, 1, code);
  // In this fixture the store aliases the load. Moving the read after
  // the store changes (19 + 19) / 19 into (57 + 19) / 19.
});

test('a W write kills the loaded carrier after a high product has been computed', () => {
  const model = modelOf([
    'ldr x8, [x23]', ...SIGNED_19, 'smulh x23, x8, x9',
    'mov x24, x23', 'mov w8, w17', 'add x0, x24, x11', 'ret',
  ]);
  const graph = buildValues(model);
  const text = render(graph.defs.get(8).x0);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'overwritten_load_test' }));
  assert.equal(text, 'x24 + x11');
  const load = code.indexOf('x8_1 = *(uint64 *)(x23);');
  const high = code.indexOf('x24 = smulh(x8_1,');
  assert.ok(load >= 0 && high > load && code.indexOf('return x24 + x11;') > high, code);
  assert.equal([...code.matchAll(/\*\s*\(uint64\s*\*\)/g)].length, 1, code);
});

for (const mode of ['pre', 'post']) for (const copied of [true, false]) {
  test(`multiply-high capture keeps ${mode}-indexed ${copied ? 'original copy' : 'updated base'} distinct`, () => {
    const loadInsn = mode === 'pre' ? 'ldr x10, [x8, #8]!' : 'ldr x10, [x8], #8';
    const model = modelOf([
      'ldr x8, [x23]', 'smulh x23, x8, x9', ...(copied ? ['mov x24, x8'] : []),
      loadInsn, copied ? 'add x0, x24, x10' : 'add x0, x8, x10', 'ret',
    ]);
    const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'writeback_snapshot_test' }));
    const saved = code.indexOf('x8_1 = *(uint64 *)(x23);');
    const update = code.indexOf('x8 = x8_1 + 8;');
    const read = code.indexOf(mode === 'pre' ? 'x10 = *(uint64 *)(x8);' : 'x10 = *(uint64 *)(x8_1);');
    assert.ok(saved >= 0 && update > saved && read > saved, code);
    assert.equal(mode === 'pre' ? update < read : read < update, true, code);
    assert.doesNotMatch(code, /x8_1 = x8_1 \+ 8;/, code);
    assert.match(code, copied ? /return x8_1 \+ x10;/ : /return x8_1 \+ 8 \+ x10;/, code);
  });
}

for (const before of [true, false]) {
  test(`canonical pinned load initializes the opaque physical copy ${before ? 'before' : 'after'} multiply-high`, () => {
    const opaque = ['mov x24, x8', 'crc32x w10, w1, x24'];
    const model = modelOf([
      'ldr x8, [x23]', ...(before ? opaque : []), 'smulh x23, x8, x9',
      ...(before ? [] : opaque), 'add x0, x23, x10', 'ret',
    ]);
    const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'opaque_copy_test' }));
    const load = code.indexOf('x8 = *(uint64 *)(x23);');
    const alias = code.indexOf('x24 = x8;');
    const asm = code.indexOf('__asm("crc32x w10, w1, x24")');
    assert.ok(load >= 0 && alias > load && asm > alias, code);
    assert.equal([...code.matchAll(/\*\(uint64 \*\)\(x23\)/g)].length, 1, code);
  });
}

for (const {instruction, emitted} of [
  {instruction: 'mov x24, x21', emitted: /x24 = x21;/},
  {instruction: 'add x24, x21, #0', emitted: /x24 = x21;/},
  {instruction: 'orr x24, x21, xzr', emitted: /x24 = x21;/},
  {instruction: 'add x24, x21, #1', emitted: /x24 = x(?:8|21) \+ 1;/},
  {instruction: 'add w24, w21, #0', emitted: /x24 = \(uint32\)x(?:8|21);/},
]) {
  test(`opaque source after clobber uses the exact copy value: ${instruction}`, () => {
    const model = modelOf([
      'ldr x8, [x23]', 'mov x21, x8', 'add x11, x8, x23', 'mov x8, x5',
      instruction, 'crc32x w10, w1, x24', 'smulh x23, x11, x9', 'add x0, x23, x10', 'ret',
    ]);
    const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'reaching_copy_test' }));
    const source = code.indexOf('x21 = x8;');
    const alias = code.search(emitted);
    const asm = code.indexOf('__asm("crc32x w10, w1, x24")');
    assert.ok(source >= 0 && alias > source && asm > alias, code);
    assert.equal([...code.matchAll(/\*\(uint64 \*\)\(x23\)/g)].length, 1, code);
  });
}

test('a direct signed high floor quotient is a truncating divide only after UXTW proves nonnegative input', () => {
  const pattern = (first) => modelOf([
    first, ...SIGNED_19, 'smulh x23, x8, x9', 'asr x0, x23, #1', 'ret',
  ]);
  const result = render(buildValues(pattern('uxtw x8, w0')).defs.get(6).x0);
  assert.match(result, /\/ 19\b/, result);
  const signAware = render(buildValues(pattern('mov x8, x0')).defs.get(6).x0);
  assert.match(signAware, /\/ 19\b.*-.*>> 63\b/, signAware);
  const raw = render(buildValues(pattern('sxtw x8, w0')).defs.get(6).x0);
  assert.doesNotMatch(raw, /\/ 19\b/, raw);
  const M = 0x1af286bca1af286cn;
  const edge = [0n, 1n, 18n, 19n, 20n, 0xffffffffn];
  let seed = 1n;
  for (let i = 0; i < 1024; ++i) {
    seed = BigInt.asUintN(32, seed * 1664525n + 1013904223n);
    edge.push(seed);
  }
  for (const n of edge) assert.equal(n * M >> 65n, n / 19n);
  assert.equal(-19n * M >> 65n, -2n);
  assert.equal(-19n / 19n, -1n);
});

test('full-width dividend sign can correct a direct positive signed high product', () => {
  const prefix = ['mov x8, x0', ...SIGNED_19, 'smulh x23, x8, x9'];
  const tail = ['asr x26, x23, #1', 'add x0, x26, x8, lsr #63'];
  const graph = (insns) => render(buildValues(modelOf([...insns, 'ret'])).defs.get(insns.length-1).x0);
  assert.match(graph([...prefix, ...tail]), /\/ 19\b/);
  for (const negative of [
    [...prefix, tail[0], 'add x0, x26, x1, lsr #63'],
    [...prefix, 'mov x8, x17', ...tail],
    [...prefix, tail[0], 'lsr w10, w8, #31', 'add x0, x26, x10'],
    [...prefix, tail[0], 'lsr x10, x8, #63', 'add w0, w26, w10'],
    [...prefix, tail[0], 'mov w25, w26', 'add x0, x25, x8, lsr #63'],
    [...prefix, 'mov w24, w23', 'asr x26, x24, #1', tail[1]],
    ['mov x8, x0', 'mov x9, #0x8000000000000000', 'smulh x23, x8, x9', ...tail],
  ]) {
    const raw = graph(negative);
    // The ASR may already be normalized to /19 minus its own sign;
    // the unrelated or narrowed correction must remain a separate operation.
    if (/\/ 19\b/.test(raw)) assert.match(raw, /\/ 19\b.*-.*>> 63\b.*\+.*>> (?:31|63)\b/, raw);
    else assert.match(raw, /\+.*>> (?:31|63)\b/, raw);
  }
  const M = 0x1af286bca1af286cn, limit = 1n << 63n;
  const edge = [-limit, -limit+1n, -20n, -19n, -18n, -1n, 0n, 1n, 18n, 19n, 20n, limit-1n];
  let seed = 17n;
  for (let i = 0; i < 1024; ++i) {
    seed = BigInt.asIntN(64, seed * 6364136223846793005n + 1442695040888963407n);
    edge.push(seed);
  }
  for (const n of edge) {
    const high = n*M >> 64n;
    assert.equal((BigInt.asUintN(64, high) >> 63n), (BigInt.asUintN(64, n) >> 63n));
    assert.equal((high >> 1n) + (BigInt.asUintN(64, n) >> 63n), n / 19n);
  }
});

test('nonnegative high products with a corrected loaded input still read it once', () => {
  for (const signSource of ['x23', 'x26', 'x8']) {
    const model = modelOf([
      'ldr w8, [x0]', ...SIGNED_19, 'smulh x23, x8, x9', 'asr x26, x23, #1',
      `add x0, x26, ${signSource}, lsr #63`, 'ret',
    ]);
    const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'synthetic_loaded_correction' }));
    assert.equal((code.match(/\*\(uint32\s*\*\)/g) || []).length, 1, code);
    assert.match(code, /\/ 19\b/, code);
  }
});

test('LLVM-style signed high product with no extra shift recovers truncation', () => {
  const graph = (lines) => render(buildValues(modelOf([...lines, 'ret'])).defs.get(lines.length - 1).x0);
  const limit = 1n << 63n;
  for (const d of [3n, 9n, 19n, 27n]) {
    const m = ((1n << 64n) + d - 1n) / d;
    // AArch64 libLLVM 19 uses this exact high-product/sign-correction graph.
    const insns = [`mov x9, #0x${m.toString(16)}`, 'smulh x23, x0, x9'];
    assert.match(graph([...insns, 'add x0, x23, x23, lsr #63']), new RegExp(`/ ${d}\\b`));
    for (const x of [-limit, -limit + 1n, -d - 1n, -d, -d + 1n, -1n, 0n, 1n, d - 1n, d, d + 1n, limit - 1n]) {
      assert.equal((x*m >> 64n) + (x < 0n ? 1n : 0n), x/d);
    }
  }
  // ceil(2^64/5) is not sufficient: error 4 overshoots for large signed inputs.
  const oversizedError = 0x3333333333333334n, witness = limit - 4n;
  assert.equal((witness * oversizedError >> 64n), witness / 5n + 1n);
  const insns = ['mov x9, #0xd79435e50d79436', 'smulh x23, x0, x9'];
  for (const lines of [
    [...insns, 'add x0, x23, x1, lsr #63'],
    [...insns, 'lsr x10, x23, #63', 'add w0, w23, w10'],
    [...insns, 'mov w24, w23', 'add x0, x24, x23, lsr #63'],
    ['mov x9, #0xd79435e50d79437', insns[1], 'add x0, x23, x23, lsr #63'],
    ['mov x9, #0x3333333333333334', insns[1], 'add x0, x23, x23, lsr #63'],
    ['ldr x8, [x0]', insns[0], 'smulh x23, x8, x9', 'add x0, x23, x23, lsr #63'],
  ]) {
    const out = graph(lines);
    assert.doesNotMatch(out, /\s\/\s\d/, out);
  }
});

test('positive signed high floor is quotient minus divisor-independent sign, without adding an evaluation', () => {
  const p = 1n << 65n, limit = 1n << 63n;
  const evalValue = (n, x) => {
    if (n.k === 'arg') return x;
    if (n.k === 'const') return n.v;
    if (n.op === 'sub') return BigInt.asIntN(64, evalValue(n.a, x) - evalValue(n.b, x));
    if (n.op === 'shr') return BigInt.asUintN(64, evalValue(n.a, x)) >> evalValue(n.b, x);
    if (n.op === 'sdiv') return evalValue(n.a, x) / evalValue(n.b, x);
    throw new Error('unexpected synthetic expression shape: ' + n.k + '/' + n.op);
  };
  for (const divisor of [7n, 9n, 19n, 27n]) {
    const magic = (p + divisor - 1n) / divisor;
    const model = modelOf([`mov x9, #0x${magic.toString(16)}`, 'smulh x23, x0, x9', 'asr x0, x23, #1', 'ret']);
    const value = buildValues(model).defs.get(2).x0;
    assert.equal(value.op, 'sub', render(value));
    assert.equal(value.a.op, 'sdiv');
    assert.equal(value.b.op, 'shr');
    assert.strictEqual(value.a.a, value.b.a, 'both operations name the same stable captured input');
    const inputs = [-limit, -limit + 1n, -divisor - 1n, -divisor, -divisor + 1n, -1n, 0n, 1n,
      divisor - 1n, divisor, divisor + 1n, limit - 1n];
    let seed = 27n;
    for (let i = 0; i < 256; ++i) {
      seed = BigInt.asIntN(64, seed * 6364136223846793005n + 1442695040888963407n);
      inputs.push(seed);
    }
    for (const n of inputs) {
      assert.equal(evalValue(value, n), BigInt.asIntN(64, n * magic >> 64n) >> 1n);
    }
    const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'synthetic_signed_floor' }));
    assert.match(code, new RegExp(`/ ${divisor}\\b.*-.*>> 63\\b`), code);
    assert.doesNotMatch(code, /smulh\(/, code);
  }
});

test('signed-floor rewrites compose with matching corrections but do not invent a new read', () => {
  const prefix = [...SIGNED_19, 'smulh x23, x0, x9', 'asr x26, x23, #1'];
  for (const signSource of ['x0', 'x23', 'x26']) {
    const model = modelOf([...prefix, `add x0, x26, ${signSource}, lsr #63`, 'ret']);
    const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'synthetic_signed_correction' }));
    assert.equal((code.match(/\/ 19\b/g) || []).length, 1, code);
    assert.doesNotMatch(code, />> 63\b/, code);
  }

  const model = modelOf(['ldr x8, [x0]', ...SIGNED_19, 'smulh x23, x8, x9', 'asr x0, x23, #1', 'ret']);
  const code = decompiledText(decompileLegacy(model, { addr: 0x100000n, name: 'synthetic_effectful_floor' }));
  assert.equal((code.match(/\*\(uint64\s*\*\)/g) || []).length, 1, code);
  assert.doesNotMatch(code, /\/ 19\b/, code);
});

test('signed-floor normalization retains W narrowing and the original value across alias clobbers', () => {
  const prefix = ['mov x8, x0', ...SIGNED_19, 'smulh x23, x8, x9'];
  const asr = 'asr x26, x23, #1', correction = 'add x0, x26, x8, lsr #63';
  const legacy = lines => decompiledText(decompileLegacy(modelOf([...lines, 'ret']),
    { addr: 0x100000n, name: 'synthetic_narrow_or_aliased' }));
  const beforeW = legacy([...prefix, 'mov w24, w23', 'asr x26, x24, #1', correction]);
  assert.match(beforeW, /\(uint32\)smulh.*>> 1\b.*\+.*>> 63\b/, beforeW);
  assert.doesNotMatch(beforeW, /\/ 19\b/, beforeW);
  const afterW = legacy([...prefix, asr, 'mov w25, w26', 'add x0, x25, x8, lsr #63']);
  assert.match(afterW, /\(uint32\).*\/ 19\b.*-.*>> 63\b.*\+.*>> 63\b/, afterW);
  const inputClobber = legacy([...prefix, 'mov x0, x17', 'asr x0, x23, #1']);
  assert.match(inputClobber, /x0 = x17;\s*return .*a1\) \/ 19\b.*a1\) >> 63\b/, inputClobber);
  const alias = legacy(['mov x22, x17', 'mov x8, x22', ...SIGNED_19, 'smulh x23, x8, x9',
    'mov x17, x0', asr, 'add x0, x26, x22, lsr #63']);
  assert.match(alias, /x22 = x17;[\s\S]*x23 = smulh\(x17,[^;]+;\s*x17 = a1;/, alias);
  assert.match(alias, /return .*x23\) >> 1\b.*x22\) >> 63\b/, alias);

  const n = -19n, m = 0x1af286bca1af286cn;
  const high = n * m >> 64n, floor = high >> 1n;
  assert.equal((BigInt.asUintN(32, high) >> 1n) + 1n, 2147483647n);
  assert.equal(BigInt.asUintN(32, floor) + 1n, 4294967295n);
  assert.equal(floor, -2n);
  assert.equal(n / 19n, -1n);
});

test('biased floor uses the existing exact full-width load pin before stores and across carrier kills', () => {
  const start = ['ldr x8, [x23]', ...SIGNED_19];
  const high = 'smulh x23, x8, x9', asr = 'asr x26, x23, #1';
  const c = lines => decompiledText(decompileLegacy(modelOf([...lines, 'ret']),
    { addr: 0x100000n, name: 'synthetic_pinned_operand' }));
  const once = code => assert.equal((code.match(/\*\(uint64\s*\*\)\(x23\)/g) || []).length, 1, code);
  const beforeStore = c([...start, high, 'str x20, [x19]', 'asr x0, x23, #1']);
  once(beforeStore);
  assert.match(beforeStore, /x8 = \*\(uint64 \*\)\(x23\);\s*\*\(uint64 \*\)\(x19\) = x20;\s*return .*\/ 19\b.*-.*>> 63\b/, beforeStore);
  const alreadySealed = c([...start, 'str x20, [x19]', high, 'asr x0, x23, #1']);
  once(alreadySealed);
  assert.doesNotMatch(alreadySealed, /\/ 19\b/, alreadySealed);

  for (const [write, marker] of [['mov w8, #1', 1], ['mov x8, #109', 109]]) {
    const before = c([...start, high, write, 'asr x0, x23, #1']);
    once(before);
    assert.match(before, /x23 = smulh\(x8_1,/);
    assert.doesNotMatch(before, /\/ 19\b/, before);

    const after = c([...start, high, asr, write, 'add x0, x26, x8']);
    once(after);
    assert.match(after, /x26 = .*x8_1\) \/ 19\b.*x8_1\) >> 63\b.*;/, after);
    assert.ok(after.includes(`return x26 + ${marker};`), after);
  }
  const shared = c([...start, high, asr, 'str x23, [x20]', 'mov x0, x26']);
  once(shared);
  assert.match(shared, /x8 = \*\(uint64 \*\)\(x23\);\s*\*\(uint64 \*\)\(x20\) = smulh\(x8,[^;]+;\s*return .*\/ 19\b.*-.*>> 63\b/, shared);
});

test('an exact direct call carrier is evaluated once before any subsequent call', () => {
  const prefix = ['mov x0, x23', 'bl #0x100200', ...SIGNED_19, 'smulh x23, x0, x9', 'asr x26, x23, #1'];
  const lines = [...prefix, 'bl #0x100300', 'mov x0, x26', 'ret'];
  const code = decompiledText(decompileLegacy(modelOf(lines), { addr: 0x100000n, name: 'synthetic_pin_call' }));
  assert.equal((code.match(/sub_100200\(/g) || []).length, 1, code);
  assert.equal((code.match(/sub_100300\(/g) || []).length, 1, code);
  assert.match(code, /sub_100200\([^;]*;[\s\S]*x26 = .*\/ 19\b.*-.*>> 63\b[^;]*;[\s\S]*sub_100300\(/, code);
});

test('full-width mask and logical shift prove a nonnegative pure dividend without a repeat', () => {
  const renderLegacy = (prefix, tail = ['asr x0, x23, #1']) => {
    const code = decompiledText(decompileLegacy(modelOf([...prefix, ...SIGNED_19, 'smulh x23, x8, x9', ...tail, 'ret']),
      { addr: 0x100000n, name: 'synthetic_nonnegative_dag' }));
    return code;
  };
  const mask = renderLegacy(['and x8, x0, #0xff']);
  assert.match(mask, /\(a1 & 255\) \/ 19\b/, mask);
  assert.doesNotMatch(mask, />> 63\b/, mask);
  const logical = renderLegacy(['lsr x8, x0, #1']);
  assert.match(logical, /a1\) >> 1\) \/ 19\b/, logical);
  const corrected = renderLegacy(['and x8, x0, #0xff'], ['asr x26, x23, #1', 'add x0, x26, x23, lsr #63']);
  assert.match(corrected, /\(a1 & 255\) \/ 19\b/, corrected);
  assert.doesNotMatch(corrected, /smulh|>> 63\b/, corrected);
  for (const prefix of [
    ['and x8, x0, #0x8000000000000001'],
    ['add x8, x0, #3'],
    ['ldr x8, [x0]', 'and x8, x8, #0xff'],
  ]) {
    const raw = renderLegacy(prefix);
    assert.doesNotMatch(raw, /\/ 19\b/, raw);
  }
  const m = 0x1af286bca1af286cn, cap = 1n << 63n;
  for (const x of [-cap, -cap + 1n, -19n, -1n, 0n, 1n, 19n, cap - 1n]) {
    for (const n of [BigInt.asUintN(64, x) & 255n, BigInt.asUintN(64, x) >> 1n]) {
      assert.equal((n * m >> 64n) >> 1n, n / 19n);
    }
  }
});

test('pure 64-bit arithmetic over sealed call or load carriers pins once and folds signed floor', () => {
  const c = (lines, name = 'synthetic_sealed_call_mul') =>
    decompiledText(decompileLegacy(modelOf([...lines, 'ret']), { addr: 0x100000n, name }));

  // BattleCats pattern: saved call result -> sxtw + mul x8 -> smulh x23, x8 -> asr x26 -> clobber w8 -> sign-fix add.
  const battlecats = c([
    'bl #0x100200', 'mov x26, x0', 'add x0, sp, #0x48', 'bl #0x100300',
    ...SMULH_1000, 'asr x26, x23, #7', 'ldrsb w8, [sp, #0x5f]',
    'add x23, x26, x23, lsr #63', 'mov x0, x23',
  ]);
  assert.equal((battlecats.match(/sub_100200\(/g) || []).length, 1, battlecats);
  assert.equal((battlecats.match(/sub_100300\(/g) || []).length, 1, battlecats);
  assert.match(battlecats, /x8_1 = .*x23.*x0_1.*;[\s\S]*x26 = .*x8_1\) \/ 1000\b.*-.*x8_1\) >> 63\b/, battlecats);
  assert.match(battlecats, /return x26 \+ \(\(uint64_t\)\(x23_1\) >> 63\);/, battlecats);

  // Direct sign-fix without intervening w8 kill cancels the bias cleanly.
  const cancelled = c([
    'bl #0x100200', 'mov x26, x0', 'bl #0x100300',
    'sxtw x8, w26', 'mul x8, x23, x8', ...SIGNED_19,
    'smulh x23, x8, x9', 'asr x26, x23, #1', 'add x0, x26, x23, lsr #63',
  ]);
  assert.equal((cancelled.match(/sub_100200\(/g) || []).length, 1, cancelled);
  assert.equal((cancelled.match(/sub_100300\(/g) || []).length, 1, cancelled);
  assert.match(cancelled, /return \(int64_t\)\(x8\) \/ 19;/, cancelled);
  assert.doesNotMatch(cancelled, /smulh|>> 63\b/, cancelled);

  // Killing x8 before asr or killing x26 before smulh must still decline folding.
  const killBeforeAsr = c([
    'bl #0x100200', 'mov x26, x0', 'mov x0, #1',
    ...SMULH_1000, 'mov w8, #1', 'asr x26, x23, #7', 'mov x0, x26',
  ]);
  assert.doesNotMatch(killBeforeAsr, /\/ 1000\b/, killBeforeAsr);

  const killBeforeSmulh = c([
    'bl #0x100200', 'mov x26, x0', 'mov x0, #1',
    'sxtw x8, w26', 'mul x8, x23, x8', 'mov x26, #99',
    ...SMULH_1000.slice(2), 'asr x26, x23, #7', 'mov x0, x26',
  ]);
  assert.doesNotMatch(killBeforeSmulh, /\/ 1000\b/, killBeforeSmulh);

  // Store-sealed load feeding a 64-bit mul keeps a single load before the store.
  const sealedLoad = c([
    'ldr x26, [x19]', 'str x20, [x21]', 'mul x8, x23, x26', ...SIGNED_19,
    'smulh x23, x8, x9', 'asr x26, x23, #1', 'mov x0, x26',
  ]);
  assert.equal((sealedLoad.match(/\*\(uint64 \*\)\(x19\)/g) || []).length, 1, sealedLoad);
  assert.match(sealedLoad, /\*\(uint64 \*\)\(x19\);[\s\S]*\*\(uint64 \*\)\(x21\) = x20;[\s\S]*\/ 19\b.*-.*>> 63\b/, sealedLoad);
});

test('self-overwriting SMULH over a mutable register does not fold subsequent ASR/sign-fix to divide the overwritten result', () => {
  const c = (lines, name = 'synthetic_self_clobber_smulh') =>
    decompiledText(decompileLegacy(modelOf([...lines, 'ret']), { addr: 0x100000n, name }));

  // After a branch join, x8 is a mutable register (not an immutable arg).
  // `smulh x8, x8, x9` overwrites x8 with the high product (20 for input 190).
  // Folding the trailing shift(s) to `(int64_t)(x8) / 19` would divide 20/19 = 1 instead of 10.
  const joinSelfAsr = c([
    'cbz x1, #0x10000c', 'mov x8, x0', 'b #0x100010', 'add x8, x0, #1',
    ...SIGNED_19, 'smulh x8, x8, x9', 'str x8, [x1]', 'str x8, [x2]', 'asr x0, x8, #1',
  ]);
  assert.doesNotMatch(joinSelfAsr, /\/ 19\b/, joinSelfAsr);
  assert.match(joinSelfAsr, /x8 = smulh\(x8,[\s\S]*return \(int64_t\)\(x8\) >> 1;/, joinSelfAsr);

  const joinSelfSignFix = c([
    'cbz x1, #0x10000c', 'mov x8, x0', 'b #0x100010', 'add x8, x0, #1',
    ...SIGNED_19, 'smulh x8, x8, x9', 'str x8, [x1]', 'str x8, [x2]',
    'asr x26, x8, #1', 'add x0, x26, x8, lsr #63',
  ]);
  assert.doesNotMatch(joinSelfSignFix, /\/ 19\b/, joinSelfSignFix);
  assert.match(joinSelfSignFix, /x8 = smulh\(x8,[\s\S]*>> 1[\s\S]*>> 63/, joinSelfSignFix);

  const joinAddSelfSignFix = c([
    'cbz x1, #0x10000c', 'mov x8, x0', 'b #0x100010', 'add x8, x0, #2',
    'add x8, x8, #1', ...SIGNED_19, 'smulh x8, x8, x9', 'str x8, [x1]', 'str x8, [x2]',
    'asr x26, x8, #1', 'add x0, x26, x8, lsr #63',
  ]);
  assert.doesNotMatch(joinAddSelfSignFix, /\/ 19\b/, joinAddSelfSignFix);

  // Immutable parameter `a1` (`x0`) is still safe when `smulh x0, x0, x9` writes `x0`.
  const argSelfSignFix = c([
    ...SIGNED_19, 'smulh x0, x0, x9', 'str x0, [x1]', 'str x0, [x2]',
    'asr x26, x0, #1', 'add x0, x26, x0, lsr #63',
  ]);
  assert.match(argSelfSignFix, /return \(int64_t\)\(a1\) \/ 19;/, argSelfSignFix);
});

test('diagnoseDirectSignedDivision distinguishes self-clobbered SMULH from rounding-bound failures', () => {
  const mkNode = (selfClobberedInput) => {
    const smulh = {
      k: 'bin',
      op: 'smulh',
      a: { k: 'reg', reg: 'x8', bits: 64 },
      b: { k: 'const', v: 0x1af286bca1af286cn, bits: 64 },
      bits: 64,
      ...(selfClobberedInput ? { selfClobberedInput: true } : {}),
    };
    const sar = { k: 'bin', op: 'sar', a: smulh, b: { k: 'const', v: 1n, bits: 64 }, bits: 64 };
    const signFixAdd = {
      k: 'bin',
      op: 'add',
      a: sar,
      b: { k: 'bin', op: 'shr', a: smulh, b: { k: 'const', v: 63n, bits: 64 }, bits: 64 },
      bits: 64,
    };
    return { sar, signFixAdd };
  };

  const unmarked = mkNode(false);
  assert.equal(diagnoseDirectSignedDivision(unmarked.sar), null);
  assert.equal(diagnoseDirectSignedDivision(unmarked.signFixAdd), null);

  const marked = mkNode(true);
  assert.doesNotMatch(render(marked.sar), /\/ 19\b/);
  assert.doesNotMatch(render(marked.signFixAdd), /\/ 19\b/);
  assert.deepEqual(diagnoseDirectSignedDivision(marked.sar), {
    divisor: 19n,
    reason: 'self-clobbered-input',
    carrierKind: 'opaque/effectful',
  });
  assert.deepEqual(diagnoseDirectSignedDivision(marked.signFixAdd), {
    divisor: 19n,
    reason: 'self-clobbered-input',
    carrierKind: 'opaque/effectful',
  });
});


test('textual unsigned magic division rejects a wrapping uint64 product', async () => {
  const { matchMagicDivision, magicDivisor } = await import('../js/decompiler/ida-style.js');
  assert.equal(BigInt.asUintN(64, 6n * 3074457345618258603n) >> 63n, 0n);
  assert.equal(6n / 3n, 2n);
  assert.equal(magicDivisor(3074457345618258603n, 63n, 'unsigned'), null);
  assert.equal(matchMagicDivision('((uint64_t)((uint32_t)x) * 3074457345618258603ULL) >> 63'), null);
  assert.match(matchMagicDivision('((uint64_t)((uint32_t)x) * 0xAAAAAAABULL) >> 33'), /\/ 3\b/);
});

// REG-ARM64-VECTOR-BYTES: exercise the legacy fallback through the same
// operand parser and register materializer as a decoded Mach-O function.
test('ARM64 vector reduction keeps its three inputs, byte offset and register bits', () => {
  const lines = ['eor3 v0.16b, v2.16b, v0.16b, v3.16b', 'ext v1.16b, v0.16b, v0.16b, #8',
    'eor v0.8b, v0.8b, v1.8b', 'fmov x0, d0', 'ret'];
  const words = [0xce000c40, 0x6e004001, 0x2e211c00, 0x9e660000, 0xd65f03c0];
  const model = modelOf(lines);
  model.instructions.forEach((i, n) => { i.word = words[n]; });
  const code = decompiledText(decompileLegacy(model, { addr:0x100000n, name:'reduce_bytes' }));
  assert.match(code, /v0 = v2 \^ v0 \^ v3;/);
  assert.match(code, /v1 = .*v0 >> 64.*\|.*v0 << 64/);
  assert.doesNotMatch(code, /__asm|double|<< 128|\.\.\./);
  assert.doesNotMatch(render(buildValues(model).defs.get(3).x0), /double/);
  model.instructions[2].word = 0x2e211c01;
  assert.match(render(buildValues(model).defs.get(3).x0), /double/);
  model.instructions[1].word = 0x6e000001;
  const zero = decompiledText(decompileLegacy(model, { addr:0x100000n, name:'reduce_bytes' }));
  assert.match(zero, /v1 = v0;/);
  assert.doesNotMatch(zero, /<< 128/);
});

// REG-ARM64-EOR3: unlike the legacy printer, the main engine must carry
// the complete vector through SSA, the v1 projection and the C emitter.
test('ARM64 EOR3 preserves both halves in the main semantic decompiler', () => {
  const loads = [['ldr q0, [x0]', 0x3dc00000], ['ldr q2, [x1]', 0x3dc00022], ['ldr q3, [x2]', 0x3dc00043]];
  const eor3 = ['eor3 v0.16b, v2.16b, v0.16b, v3.16b', 0xce000c40];
  const ret = ['ret', 0xd65f03c0];
  const fold = offset => [
    ['ext v1.16b, v0.16b, v0.16b, #' + offset, 0x6e000001 + (offset << 11)],
    ['eor v0.8b, v0.8b, v1.8b', 0x2e211c00], ['fmov x0, d0', 0x9e660000], ret,
  ];
  function check(rows) {
    const model = modelOf(rows.map(([text]) => text));
    model.instructions.forEach((inst, i) => { inst.word = rows[i][1]; });
    const out = decompileMain(model, { addr:0x100000n, name:'combine' });
    assert.equal(out.semantic, true);
    assert.ok(!out.legacyFallback);
    assert.equal(out.ctx.unknownInstructions, 0);
    const ops = out.ir.instructions.filter(inst => inst.row === rows.findIndex(([text]) => text.startsWith('eor3 ')));
    assert.ok(!ops.some(inst => inst.op === 'clobber'));
    assert.deepEqual(ops.filter(inst => inst.op === 'bin').map(inst => [inst.sub, inst.dst.bits]),
      [['xor', 128], ['xor', 128]]);
    const code = mainText(out);
    assert.doesNotMatch(code, /__asm|<< 128|>> 128|\.\.\./);
    return code;
  }
  const memory = check([...loads, eor3, ...fold(8)]);
  assert.match(memory, /uint128 vec_\d+;/);
  assert.match(memory, /a2.*\^.*a1.*\^.*a3/);
  assert.match(memory, />> 64.*\|.*<< 64/);
  assert.doesNotMatch(memory, /double|float/);
  const live = check([eor3, ...fold(8)]);
  assert.match(live, /uint128 a1, .*uint128 a3, uint128 a4/);
  assert.match(live, /a3 \^ a1.*\^ a4/);
  const store = check([...loads, eor3, ['str q0, [x3]', 0x3d800060], ret]);
  assert.match(store, /\*\(uint128 \*\).*a4.* = vec_\d+;/);
  // #10106: V views of 1, 2, 4 and 8 bytes are integer bit patterns.
  // In particular, storing 1 through D0 must not produce the bits of 1.0.
  for (const [view, bits, load, save] of [
    ['b', 8, 0x3d400000, 0x3d000060], ['h', 16, 0x7d400000, 0x7d000060],
    ['s', 32, 0xbd400000, 0xbd000060], ['d', 64, 0xfd400000, 0xfd000060],
  ]) {
    const narrow = check([
      [`ldr ${view}0, [x0]`, load], [`ldr ${view}2, [x1]`, load + 34], [`ldr ${view}3, [x2]`, load + 67],
      eor3, [`str ${view}0, [x3]`, save], ret,
    ]);
    assert.doesNotMatch(narrow, /double|float|__hex_f/);
    assert.equal(narrow.split(`*(uint${bits} *)`).length - 1, 4, narrow);
    assert.match(narrow, /a4.* = vec_\d+;/);
  }
  // A prior store must copy the same bits. A concurrent FP use must
  // instead see the original floating value, from a single memory read.
  for (const [view, bits, load, save, add] of [
    ['s', 32, 0xbd400000, 0xbd000080, 0x1e242803],
    ['d', 64, 0xfd400000, 0xfd000080, 0x1e642803],
  ]) {
    const read = [`ldr ${view}0, [x0]`, load];
    const copy = check([read, [`str ${view}0, [x4]`, save], ...loads.slice(1), eor3,
      ['str q0, [x3]', 0x3d800060], ret]);
    assert.doesNotMatch(copy, /double|float/);
    assert.equal(copy.split(`*(uint${bits} *)`).length - 1, 2, copy);
    const mixed = check([read, ...loads.slice(1), ['eor3 v5.16b, v2.16b, v0.16b, v3.16b', 0xce000c45],
      [`fadd ${view}3, ${view}0, ${view}4`, add], ['str q5, [x3]', 0x3d800065],
      [`str ${view}3, [x4]`, save + 3], ret]);
    const binding = mixed.match(/(load_\d+) = \*\((?:float|double) \*\).*a1\)/)?.[1];
    assert.ok(binding, mixed);
    assert.equal(mixed.split(binding + ' = ').length - 1, 1, mixed);
    assert.ok(mixed.includes(`__hex_f${bits}_to_u${bits}(${binding})`), mixed);
    assert.ok(mixed.includes(`= ${binding} + `), mixed);
  }
  assert.doesNotMatch(check([...loads, eor3, ...fold(0)]), /<<|>>/);
});

test('REG-ARM64-VECTOR-BYTES: ADDS loop tests the updated counter only once', () => {
  const model = modelOf(['mov x10, #-16', 'eor v0.8b, v1.8b, v0.8b', 'adds x10, x10, #8',
    'b.ne #0x100004', 'fmov x0, d0', 'ret']);
  const words = [0x928001ea, 0x2e201c20, 0xb100214a, 0x54ffffc1, 0x9e660000, 0xd65f03c0];
  model.instructions.forEach((i, n) => { i.word = words[n]; });
  const code = decompiledText(decompileLegacy(model, { addr:0x100000n, name:'reduce_loop' }));
  assert.doesNotMatch(code, /double|\(x10 \+ 8\) != 0/);
  assert.match(code, /x10\)? != 0/);
});

test('REG-ARM64-VECTOR-BYTES: MOV to byte zero after MOVI retains only eight bits', () => {
  const model = modelOf(['movi v0.2d, #0', 'mov v0.b[0], w9', 'eor v0.8b, v1.8b, v0.8b',
    'fmov x0, d0', 'ret']);
  const words = [0x6f00e400, 0x4e011d20, 0x2e201c20, 0x9e660000, 0xd65f03c0];
  model.instructions.forEach((i, n) => { i.word = words[n]; });
  const insert = render(buildValues(model).defs.get(1).v0);
  assert.match(insert, /& (255|0xFF)\b/i);
});

test('REG-ARM64-ADDS-FLAGS #10101: sample either operand once and keep flags across an overwrite', () => {
  const loop = (src, cc, middle = []) => decompiledText(decompileLegacy(modelOf([
    'mov x10, #-16', 'eor v0.8b, v1.8b, v0.8b', 'adds x10, ' + src,
    ...middle, 'b.' + cc + ' #0x100004', 'mov x0, x10', 'ret',
  ]), { addr:0x100000n, name:'test_flags' }));
  assert.match(loop('x9, x10', 'ne'), /while \(\(uint64\)\(x10\) != 0\)/);
  assert.match(loop('x10, #8', 'mi'), /while \(\(int64\)\(x10\) < 0\)/);
  assert.match(loop('x10, #8', 'pl'), /while \(\(int64\)\(x10\) >= 0\)/);
  const overwrite = ['crc32x w11, w1, x10', 'add x10, x2, #16', 'crc32x w12, w1, x10'];
  for (const cc of ['ne', 'mi', 'lt', 'cs', 'hi', 'vs']) {
    const code = loop('x10, #8', cc, overwrite);
    assert.match(code, /__hex_adds_l2 = \(uint64_t\)\(x10\);[\s\S]*x10 = __hex_adds_l2 \+ __hex_adds_r2;[\s\S]*x10 = .* \+ 16;/);
    const branch = code.split('while (')[1].split(';')[0];
    assert.match(branch, /__hex_adds_l2/);
    assert.match(branch, /__hex_adds_r2/);
    assert.doesNotMatch(branch, /\bx10\b/);
  }
});

test('REG-ARM64-VECTOR-BYTES #10101: shared loads and calls are evaluated once before byte insertion', () => {
  for (const [producer, word, reg, effect] of [
    ['ldr w9, [x0]', 0xb9400009, 9, /\*\(uint32 \*\)/g],
    ['bl #0x100808', 0x94000202, 0, /sub_100808\(\)/g],
  ]) {
    const model = modelOf([producer, 'movi v0.2d, #0', 'mov v0.b[0], w' + reg,
      'eor v0.8b, v1.8b, v0.8b', 'fmov x2, d0', 'add x0, x2, x' + reg, 'ret']);
    const words = [word, 0x6f00e400, 0x4e011c00 + reg * 32, 0x2e201c20, 0x9e660002,
      0x8b000040 + reg * 65536, 0xd65f03c0];
    model.instructions.forEach((i, n) => { i.word = words[n]; });
    const code = decompiledText(decompileLegacy(model, { addr:0x100000n, name:'shared_byte' }));
    assert.equal(code.match(effect)?.length, 1, code);
    const name = /\b(x\d+(?:_\d+)?) = (?:\*|sub_)/.exec(code)?.[1];
    assert.ok(name && code.indexOf(name + ' = ') < code.indexOf(' & 255;'), code);
    assert.ok(code.includes(name + ' & 255;') && code.includes(' + ' + name + ';'), code);
    // Overwriting the GP source cannot change the already inserted byte.
    const overwrite = modelOf([producer, 'movi v0.2d, #0', 'mov v0.b[0], w' + reg,
      'mov x' + reg + ', #7', 'eor v0.8b, v1.8b, v0.8b', 'fmov x2, d0', 'add x0, x2, x' + reg, 'ret']);
    words.splice(3, 0, 0xd28000e0 + reg);
    overwrite.instructions.forEach((i, n) => { i.word = words[n]; });
    const changed = decompiledText(decompileLegacy(overwrite, { addr:0x100000n, name:'overwritten_byte' }));
    assert.equal(changed.match(effect)?.length, 1, changed);
    assert.match(changed, /(?:sub_100808\(\)|\*\(uint32 \*\)\(a1\)) & 255;/);
    assert.match(changed, /return .* \+ 7;/);
  }
});
