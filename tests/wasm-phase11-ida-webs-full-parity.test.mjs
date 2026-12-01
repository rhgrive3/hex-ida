import test from 'node:test';
import assert from 'node:assert/strict';

import { splitWebs } from '../js/decompiler/ida-webs.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';
import {
  resetAllTelemetry,
  getWasmCallCounts,
  getFallbackCounts,
} from '../js/core/wasm-telemetry.js';

function mkRecs(lines) {
  return lines.map((line) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 2);
    const code = m[2];
    return {
      indent,
      code,
      kind: /^(?:unsigned|signed|const|uint|int|__int|_DWORD|_QWORD|_WORD|_BYTE|float|double|size_t|uintptr_t|intptr_t|bool|_Bool|long|short|char)\b/.test(code) ? 'decl' : 'stmt',
      blank: code.length === 0,
      removed: false,
      cmt: '',
    };
  });
}

function assertWebsParity(lines, { candidates, bodyIndent = 1, nameTaken = () => false, isDecl = null }) {
  const recsJs = mkRecs(lines);
  const recsWasm = mkRecs(lines);

  resetAllTelemetry();
  const resJs = splitWebs(recsJs, { candidates, bodyIndent, nameTaken, isDecl, _engine: 'js' });

  resetAllTelemetry();
  const resWasm = splitWebs(recsWasm, { candidates, bodyIndent, nameTaken, isDecl, _engine: 'wasm' });
  const calls = getWasmCallCounts();
  const fallbacks = getFallbackCounts();

  assert.deepEqual(resWasm, resJs, 'splitWebs return value mismatch (JS vs WASM)');
  assert.deepEqual(
    recsWasm.map((r) => ({ code: r.code, removed: r.removed, cmt: r.cmt })),
    recsJs.map((r) => ({ code: r.code, removed: r.removed, cmt: r.cmt })),
    'splitWebs in-place rec mutations mismatch (JS vs WASM)',
  );
  return { resWasm, calls, fallbacks };
}

test('Phase 11 parity: web splitting, reverse added order, noEntry, stack comment, and bail', () => {
  const { calls, fallbacks } = assertWebsParity([
    '  uint64 x0 = 0;',
    '  uint64 local_sp_10 = 0;',
    '  x0 = f1();',
    '  use(x0);',
    '  x0 = f2();',
    '  use(x0);',
    '  x0 = f3();',
    '  use(x0);',
    '  local_sp_10 = g1();',
    '  use(local_sp_10);',
    '  local_sp_10 = g2();',
    '  return local_sp_10;',
  ], { candidates: new Set(['x0', 'local_sp_10']) });

  assert.ok(((calls.ida_webs_full ?? 0) + (calls.ida_style_full ?? 0)) >= 1, 'ida_webs_full must be invoked');
  assert.equal(Object.keys(fallbacks).length, 0, `unexpected fallbacks: ${JSON.stringify(fallbacks)}`);

  // Bail case: duplicate labels
  assertWebsParity([
    '  uint64 x0 = 0;',
    'L1:',
    '  x0 = 1;',
    'L1:',
    '  return x0;',
  ], { candidates: new Set(['x0']) });
});

test('Phase 11 parity: coalescing (wHasHighBits chain, roundMerged, u32<->u64, dead self-update)', () => {
  // wHasHighBits propagation
  assertWebsParity([
    '  uint64 x0 = a1;',
    '  uint64 x8 = 0;',
    '  uint64 x9 = 0;',
    '  x8 = (uint32_t)(x0);',
    '  x9 = (uint32_t)(x8);',
    '  return x9 + 1;',
  ], { candidates: new Set(['x0', 'x8', 'x9']) });

  // roundMerged sibling copy protection
  assertWebsParity([
    '  uint32_t local_sp_1c = a1;',
    '  uint64 x8 = 0;',
    '  uint64 x9 = 0;',
    '  x8 = local_sp_1c;',
    '  x9 = local_sp_1c;',
    '  x8 = (uint32_t)(x8 << 1);',
    '  return (uint32_t)(x8 + x9 + 1);',
  ], { candidates: new Set(['x8', 'x9', 'local_sp_1c']) });

  // Dead pure self-update vs trapping /=
  assertWebsParity([
    '  uint64 x8 = a1;',
    '  uint64 x9 = a2;',
    '  x8 -= 3;',
    '  x9 /= a3;',
    '  return 0;',
  ], { candidates: new Set(['x8', 'x9']) });
});

test('Phase 11 parity: read-only param forwarding (Pass A/B/C), switch/for CFGs, and nameTaken collision', () => {
  // Pass B + Pass C param forwarding
  assertWebsParity([
    '  uint64 x0 = ((uint64)(uintptr_t)s1);',
    '  int w1 = n;',
    '  uint32_t v1 = 0;',
    '  v1 = (uint32_t)w1;',
    '  if (x0 == 0)',
    '    return 0;',
    '  puts(x0);',
    '  x0 = alloc_buf();',
    '  return (int)v1 + (int)x0;',
  ], { candidates: new Set(['x0', 'w1']) });

  // Jump-table switch + nested for
  assertWebsParity([
    '  uint64 x0 = a1;',
    '  uint64 x8 = 0;',
    '  switch ((uint64_t)x0) {',
    '    case 0: goto L0;',
    '    case 1: return 1;',
    '    default: break;',
    '  }',
    'L0:',
    '  for (x8 = 0; x8 < 10; ++x8) {',
    '    use(x8);',
    '  }',
    '  return x8;',
  ], { candidates: new Set(['x0', 'x8']) });

  // Custom nameTaken blocking x0_2..x0_35 triggers safe fallback with 1:1 parity
  const blocked = new Set();
  for (let k = 2; k <= 35; k++) blocked.add(`x0_${k}`);
  const recsJs = mkRecs([
    '  uint64 x0 = 0;',
    '  x0 = f1();',
    '  use(x0);',
    '  x0 = f2();',
    '  return x0;',
  ]);
  const recsWasm = mkRecs([
    '  uint64 x0 = 0;',
    '  x0 = f1();',
    '  use(x0);',
    '  x0 = f2();',
    '  return x0;',
  ]);
  resetAllTelemetry();
  const resJs = splitWebs(recsJs, { candidates: new Set(['x0']), bodyIndent: 1, nameTaken: (n) => blocked.has(n), _engine: 'js' });
  resetAllTelemetry();
  const resWasm = splitWebs(recsWasm, { candidates: new Set(['x0']), bodyIndent: 1, nameTaken: (n) => blocked.has(n), _engine: 'wasm' });
  assert.deepEqual(resWasm, resJs);
  assert.deepEqual(recsWasm.map((r) => r.code), recsJs.map((r) => r.code));
});

test('Phase 11 parity: end-to-end idaStyleText JS vs WASM with zero ida_webs_full fallbacks', () => {
  const src = [
    'uint64_t demo_webs(uint64_t a1, uint64_t a2) {',
    '  uint64_t x0 = a1;',
    '  uint64_t x1 = a2;',
    '  uint64_t x8 = 0;',
    '  uint64_t x19 = 0;',
    '  x0 = malloc(16);',
    '  x19 = x0;',
    '  x0 = malloc(32);',
    '  use_pair(x19, x0, x1);',
    '  x8 = (uint32_t)(x1 + 1);',
    '  return x8;',
    '}',
  ].join('\n');

  const outJs = idaStyleText(src, { _engine: 'js' });
  resetAllTelemetry();
  const outWasm = idaStyleText(src, { _engine: 'wasm' });
  const calls = getWasmCallCounts();
  const fallbacks = getFallbackCounts();

  assert.deepEqual(outWasm, outJs);
  assert.ok(((calls.ida_webs_full ?? 0) + (calls.ida_style_full ?? 0)) >= 1, `expected ida_webs_full or ida_style_full >= 1, got ${JSON.stringify(calls)}`);
  for (const k of Object.keys(fallbacks)) {
    assert.ok(!k.startsWith('ida_webs'), `unexpected ida_webs fallback: ${k}`);
  }
});

test('Phase 11 parity: nameTaken > 32 fallback telemetry, do-while CFG, Pre-Web DCE, DSU 5c/5d, and K==0 noEntry', () => {
  // 1. nameTaken > 32 collision triggers safe JS fallback without double-counting wasm calls
  const blocked = new Set();
  for (let k = 2; k <= 34; k++) blocked.add(`x0_${k}`);
  const linesColl = [
    '  uint64_t x0 = 0;',
    '  x0 = f1();',
    '  use(x0);',
    '  x0 = f2();',
    '  return x0;',
  ];
  const rJs = mkRecs(linesColl);
  const rWasm = mkRecs(linesColl);
  const resJs = splitWebs(rJs, { candidates: new Set(['x0']), bodyIndent: 1, nameTaken: (n) => blocked.has(n), _engine: 'js' });
  resetAllTelemetry();
  const resWasm = splitWebs(rWasm, { candidates: new Set(['x0']), bodyIndent: 1, nameTaken: (n) => blocked.has(n), _engine: 'wasm' });
  const fb = getFallbackCounts();
  const calls = getWasmCallCounts();
  assert.deepEqual(resWasm, resJs);
  assert.deepEqual(rWasm.map((r) => r.code), rJs.map((r) => r.code));
  assert.equal(fb['ida_webs_full:name_collision'], 1, `expected name_collision fallback, got ${JSON.stringify(fb)}`);
  assert.equal(calls.ida_webs_full ?? 0, 0, `expected no wasm success count on fallback, got ${JSON.stringify(calls)}`);

  // 2. do-while CFG + Pre-Web DCE + DSU 5d (0-use dead defs merged)
  assertWebsParity([
    '  uint64_t x0 = a1;',
    '  uint64_t x8 = 0;',
    '  x8 = (uint32_t)(a1 + 1);',
    '  x8 = (uint32_t)(x8);',
    '  do {',
    '    x0 = log_a();',
    '    x0 = log_b();',
    '    x8 = (uint32_t)(x8 - 1);',
    '  } while (x8 != 0);',
    '  return x8;',
  ], { candidates: new Set(['x0', 'x8']), bodyIndent: 1 });

  // 3. Pass A synthetic param a1 forwarding across general call
  assertWebsParity([
    '  uint64_t x0 = 0;',
    '  x0 = (uint32_t)a1;',
    '  mutate_global();',
    '  return (int32_t)x0;',
  ], { candidates: new Set(['x0']), bodyIndent: 1 });

  // 4. K == 0 (declared unused variable) still reports noEntry identically
  assertWebsParity([
    '  uint64_t x0 = 0;',
    '  return 1;',
  ], { candidates: new Set(['x0']), bodyIndent: 1 });

  // 5. Pure-dead-def <<= / >>= side effect and operator-precedence mask edge cases
  assertWebsParity([
    '  uint64_t x0 = a1;',
    '  uint64_t x8 = 0;',
    '  x8 = (x0 <<= 1);',
    '  return x0;',
  ], { candidates: new Set(['x0', 'x8']), bodyIndent: 1 });

  assertWebsParity([
    '  uint64_t x0 = a1;',
    '  uint64_t x8 = 0;',
    '  x8 = (uint32_t)x0;',
    '  return x8 & 1 << 32;',
  ], { candidates: new Set(['x0', 'x8']), bodyIndent: 1 });
});
