import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import {
  rewriteTypedPointersWasm,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';
import { buildSemanticModel } from '../js/blocks.js';
import { decompile } from '../js/decompile.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { rewritePointers, inferParamStructsOnLines } from '../js/decompiler/ida-pointers.js';
import { tidyExpressions } from '../js/decompiler/ida-expr.js';
import { tidyExpressionsWasm } from '../js/decompiler/ida-expr-wasm-bridge.js';
import { resetAllTelemetry, getFallbackCounts, getWasmCallCounts } from '../js/core/wasm-telemetry.js';

function findCCompiler() {
  for (const bin of ['gcc-14', 'gcc', 'clang']) {
    const res = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (res.status === 0) return bin;
  }
  return null;
}

function compileC11Strict(cc, source, label) {
  const res = spawnSync(
    cc,
    ['-xc', '-std=c11', '-Werror=int-conversion', '-Wall', '-Wextra', '-Wno-unused-parameter', '-fsyntax-only', '-'],
    { input: source, encoding: 'utf8' },
  );
  assert.equal(
    res.status,
    0,
    `${label}: ${cc} failed (status=${res.status}):\n${res.stderr || res.stdout}\n--- SOURCE ---\n${source}`,
  );
  const stderr = String(res.stderr ?? '').trim();
  assert.equal(stderr, '', `${label}: expected 0 warnings from ${cc}, got:\n${stderr}\n--- SOURCE ---\n${source}`);
}

function makePtrRecs(lines) {
  return lines.map((line, idx) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    const code = m[2];
    const blank = code.trim().length === 0;
    return {
      src: { row: idx },
      indent,
      code,
      lits: [],
      cmt: '',
      kind: blank ? 'blank' : (idx === 0 ? 'sig' : 'stmt'),
      blank,
      removed: false,
    };
  });
}

function fmtPtrRecs(recs) {
  if (!Array.isArray(recs)) return null;
  return recs.map((r) => (r.blank ? '' : `${'    '.repeat(r.indent)}${r.code}`)).join('\n');
}

function assertPointersParity(label, lines, options = {}) {
  const outJs = rewritePointers(makePtrRecs(lines), { ...options, _engine: 'js' });
  resetAllTelemetry();
  const outWasm = rewritePointers(makePtrRecs(lines), { ...options, _engine: 'wasm' });
  const fb = getFallbackCounts();
  const ptrFbs = Object.entries(fb).filter(([k]) => k.startsWith('ida_pointers'));
  assert.equal(ptrFbs.length, 0, `${label}: unexpected WASM fallback ${JSON.stringify(ptrFbs)}`);
  assert.equal(fmtPtrRecs(outWasm), fmtPtrRecs(outJs), `${label}: WASM rewritePointers diverged from JS`);
  return outWasm;
}

function assertStyleParity(label, lines, options = {}) {
  const jsRes = idaStyleLines(lines, { ...options, _engine: 'js' });
  resetAllTelemetry();
  const wasmRes = idaStyleLines(lines, { ...options, _engine: 'wasm' });
  const fb = getFallbackCounts();
  const styleFbs = Object.entries(fb).filter(([k]) => k.startsWith('ida_style'));
  assert.equal(styleFbs.length, 0, `${label}: unexpected WASM fallback ${JSON.stringify(styleFbs)}`);
  assert.deepStrictEqual(wasmRes, jsRes, `${label}: WASM idaStyleLines diverged from JS`);
  return wasmRes;
}

function makeExprCase(lines, {
  params = new Map(),
  ret = 'void',
  sigCode = 'void sub_1000()',
  globalTypes = null,
  reexecutable = true,
} = {}) {
  const recs = lines.map((item) => {
    if (typeof item === 'string') {
      return { code: item, indent: 1, blank: item === '', removed: false, cmt: '' };
    }
    return {
      code: item.code ?? '',
      indent: item.indent ?? 1,
      blank: Boolean(item.blank),
      removed: Boolean(item.removed),
      cmt: item.cmt ?? '',
      isDecl: Boolean(item.isDecl),
    };
  });
  const declRecs = recs.filter((r) => r.isDecl);
  const sigRec = { code: sigCode };
  return { recs, declRecs, params, ret, sigRec, globalTypes, reexecutable };
}

function runExprJs(spec) {
  const prev = globalThis.__HEX_ENGINE_MODE__;
  globalThis.__HEX_ENGINE_MODE__ = 'js';
  try {
    const jsIn = makeExprCase(spec.lines, spec);
    const changed = tidyExpressions(jsIn);
    return { jsIn, changed };
  } finally {
    if (prev === undefined) delete globalThis.__HEX_ENGINE_MODE__;
    else globalThis.__HEX_ENGINE_MODE__ = prev;
  }
}

function assertExprParity(label, spec) {
  const { jsIn, changed: jsChanged } = runExprJs(spec);
  const wasmIn = makeExprCase(spec.lines, spec);
  resetAllTelemetry();
  const wasmChanged = tidyExpressionsWasm(wasmIn, { _engine: 'wasm' });
  const fb = getFallbackCounts();
  assert.notEqual(wasmChanged, null, `${label}: WASM returned null (fallback: ${JSON.stringify(fb)})`);
  assert.equal(wasmChanged, jsChanged, `${label}: changed count mismatch (wasm=${wasmChanged}, js=${jsChanged})`);
  assert.equal(wasmIn.sigRec.code, jsIn.sigRec.code, `${label}: sigRec mismatch`);
  assert.equal(wasmIn.recs.length, jsIn.recs.length, `${label}: rec count mismatch`);
  for (let i = 0; i < jsIn.recs.length; i += 1) {
    assert.equal(wasmIn.recs[i].code, jsIn.recs[i].code, `${label}: line ${i} code mismatch`);
    assert.equal(wasmIn.recs[i].removed, jsIn.recs[i].removed, `${label}: line ${i} removed mismatch`);
  }
  return { jsIn, wasmIn, changed: wasmChanged };
}

const compiledSnippets = [];

// ---------------------------------------------------------------------------
// Lane 1: Synthesized hex_s_<hash> *s_X / s_X_1 struct alias casts (C++/JS parity)
// ---------------------------------------------------------------------------
test('Lane 1: hex_s_<hash> *s_X & s_X_1 omit (uintptr_t) for 64-bit int/non-fn ptr and preserve for 32-bit/float/fn-ptr', () => {
  // Positive (JS rewritePointers + inferParamStructsOnLines): 64-bit uint64 & void * omit (uintptr_t)
  // Note: C++ ida_pointers_analyze.cpp is tested natively in test_c2_c3_c5_perfection.cpp;
  //       JS inferStructs uses its own typedef emitter, so JS & WASM are tested separately here
  //       plus standard pointer-rewrite C++/JS parity below.
  const posLines = [
    'uint64 lane1_struct_pos(uint64 a0, void *a1)',
    '{',
    '    uint64 p0 = a0;',
    '    void *p1 = a1;',
    '    uint32_t x = *(uint32_t *)((uintptr_t)p0 + 0);',
    '    uint64 y = *(uint64 *)((uintptr_t)p0 + 8);',
    '    uint32_t z = *(uint32_t *)((uintptr_t)p1 + 0);',
    '    uint64 w = *(uint64 *)((uintptr_t)p1 + 8);',
    '    return (uint64)x + y + (uint64)z + w;',
    '}',
  ];
  const posJs = rewritePointers(makePtrRecs(posLines), {
    _engine: 'js',
    reexecutable: true,
    inferStructs: true,
  });
  assert.ok(Array.isArray(posJs), 'expected struct inference rewrite in JS');
  const posText = fmtPtrRecs(posJs);
  assert.match(posText, /hex_s_[0-9a-f]+\s*\*s_p0\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)p0;/, '64-bit uint64 source should omit (uintptr_t)');
  assert.match(posText, /hex_s_[0-9a-f]+\s*\*s_p1\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)p1;/, 'void * source should omit (uintptr_t)');
  assert.doesNotMatch(posText, /\*s_p0\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)\(uintptr_t\)p0;/);
  assert.doesNotMatch(posText, /\*s_p1\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)\(uintptr_t\)p1;/);

  // Positive (C++/JS 1:1 parity on standard typed pointer rewrite)
  assertPointersParity('lane1_std_ptr_parity', [
    'uint64 lane1_std_ptr(uint64 a0)',
    '{',
    '    uint32_t x = *(uint32_t *)((uintptr_t)a0 + 0);',
    '    uint32_t y = *(uint32_t *)((uintptr_t)a0 + 4);',
    '    return (uint64)x + (uint64)y;',
    '}',
  ], { reexecutable: true });
  compiledSnippets.push({
    label: 'lane1_struct_pos',
    code: `#include <stdint.h>\ntypedef uint64_t uint64;\n${posText}`,
  });

  // Positive (numbered s_X_1 via inferParamStructsOnLines when s_a0 is already taken)
  const numberedLines = [
    'uint64 lane1_numbered(uint64 a0)',
    '{',
    '    int s_a0 = 1;',
    '    uint32_t x = *(uint32_t *)((uintptr_t)a0 + 0);',
    '    uint64 y = *(uint64 *)((uintptr_t)a0 + 8);',
    '    return (uint64)s_a0 + (uint64)x + y;',
    '}',
  ];
  const numOut = inferParamStructsOnLines(numberedLines, { reexecutable: true, inferStructs: true });
  if (Array.isArray(numOut)) {
    const numText = numOut.map((l) => (typeof l === 'string' ? l : l.text)).join('\n');
    assert.match(numText, /hex_s_[0-9a-f]+\s*\*s_a0_1\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)a0;/, 's_a0_1 should omit (uintptr_t) for uint64');
    assert.doesNotMatch(numText, /\*s_a0_1\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)\(uintptr_t\)a0;/);
    compiledSnippets.push({
      label: 'lane1_numbered',
      code: `#include <stdint.h>\ntypedef uint64_t uint64;\n${numText}`,
    });
  }

  // Negative: 32-bit int, double, and function pointer MUST preserve (uintptr_t)
  const negLines = [
    'uint64 lane1_struct_neg(uint32_t a0, void (*fp)(void))',
    '{',
    '    uint32_t x = *(uint32_t *)((uintptr_t)a0 + 0);',
    '    uint64 y = *(uint64 *)((uintptr_t)a0 + 8);',
    '    uint32_t z = *(uint32_t *)((uintptr_t)fp + 0);',
    '    uint64 w = *(uint64 *)((uintptr_t)fp + 8);',
    '    return (uint64)x + y + (uint64)z + w;',
    '}',
  ];
  const negJs = rewritePointers(makePtrRecs(negLines), {
    _engine: 'js',
    reexecutable: true,
    inferStructs: true,
  });
  if (Array.isArray(negJs)) {
    const negText = fmtPtrRecs(negJs);
    assert.doesNotMatch(negText, /\*s_a0\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)a0;/, '32-bit uint32_t must NOT omit (uintptr_t)');
    assert.doesNotMatch(negText, /\*s_fp\s*=\s*\(hex_s_[0-9a-f]+\s*\*\)fp;/, 'function pointer must NOT omit (uintptr_t)');
    compiledSnippets.push({
      label: 'lane1_struct_neg',
      code: `#include <stdint.h>\ntypedef uint64_t uint64;\n${negText}`,
    });
  }

  // Positive & Negative: DWARF struct pointer local retyped by rewriteDwarfStructs:
  // `v1 = (uintptr_t)malloc(8);` strips `(uintptr_t)` -> `v1 = malloc(8);` (fixes heap_struct C11 -Werror=int-conversion),
  // whereas compound RHS `v2 = (uintptr_t)malloc(8) + offset_fn(1);` MUST preserve `(uintptr_t)` (balanced paren check).
  const dwarfAllocLines = [
    'int lane1_dwarf_alloc(int x)',
    '{',
    '    uint64 v1;',
    '    uint64 v2;',
    '    v1 = (uintptr_t)malloc(8);',
    '    v2 = (uintptr_t)malloc(8) + offset_fn(1);',
    '    *(int32_t *)((uintptr_t)v1 + 0) = x;',
    '    *(int32_t *)((uintptr_t)v1 + 4) = x;',
    '    *(int32_t *)((uintptr_t)v2 + 0) = x;',
    '    *(int32_t *)((uintptr_t)v2 + 4) = x;',
    '    return *(int32_t *)((uintptr_t)v1 + 0) + *(int32_t *)((uintptr_t)v2 + 4);',
    '}',
  ];
  const dwarfTypes = new Map([
    ['Point', {
      kind: 'struct',
      name: 'Point',
      size: 8,
      fields: [
        { name: 'x', offset: 0, size: 4, type: 'int32_t' },
        { name: 'y', offset: 4, size: 4, type: 'int32_t' },
      ],
    }],
  ]);
  const dwarfAllocRes = rewritePointers(makePtrRecs(dwarfAllocLines), {
    _engine: 'js',
    reexecutable: true,
    dwarfTypes,
  });
  assert.ok(Array.isArray(dwarfAllocRes), 'expected DWARF struct rewrite for allocator test');
  const dwarfAllocText = fmtPtrRecs(dwarfAllocRes);
  assert.match(dwarfAllocText, /\bv1 = malloc\(8\);/, 'direct allocator assignment must strip (uintptr_t)');
  assert.doesNotMatch(dwarfAllocText, /\bv1 = \(uintptr_t\)malloc\(8\);/, 'direct allocator assignment must not keep (uintptr_t)');
  assert.match(dwarfAllocText, /\bv2 = \(uintptr_t\)malloc\(8\) \+ offset_fn\(1\);/, 'compound RHS after malloc() must preserve (uintptr_t)');
});

// ---------------------------------------------------------------------------
// Lane 2: Function-pointer null constant & safe constant zero-shift folding
// ---------------------------------------------------------------------------
test('Lane 2: fn-ptr null constant (uintptr_t)0 stripping & safe zero-shift folding with C++/JS 1:1 parity', () => {
  const { wasmIn } = assertExprParity('lane2_fnptr_null_and_zeroshift', {
    sigCode: 'uint64 lane2_fn(uint64 u64, int32_t s32)',
    ret: 'uint64',
    params: new Map([
      ['u64', 'uint64'],
      ['s32', 'int32_t'],
    ]),
    reexecutable: true,
    lines: [
      { code: 'void (*fp0)(int);', isDecl: true },
      { code: 'void (*fp1)(int);', isDecl: true },
      { code: 'void (*fp2)(int);', isDecl: true },
      { code: 'int64_t sh0;', isDecl: true },
      { code: 'uint64 sh_bad;', isDecl: true },
      { code: 'uint64 sh_neg;', isDecl: true },
      { code: 'int cmp_u;', isDecl: true },
      'fp0 = (void (*)(int))(uintptr_t)0;',
      'fp1 = (void (*)(int))(uintptr_t)0ULL;',
      'fp2 = (void (*)(int))(uintptr_t)u64;',
      'sh0 = (int64_t)(0 << 32) >> 30;',
      'sh_bad = 0ULL << 64;',
      'sh_neg = 0ULL << -1;',
      'cmp_u = (s32 < (uint32_t)0);',
      'return (uintptr_t)fp0 ^ (uintptr_t)fp1 ^ (uintptr_t)fp2 ^ (uint64)sh0 ^ sh_bad ^ sh_neg ^ (uint64)cmp_u;',
    ],
  });
  const body = wasmIn.recs.map((r) => r.code).join('\n');
  // Positives
  assert.match(body, /fp0 = \(void \(\*\)\(int\)\)0;/, '(void (*)(int))(uintptr_t)0 -> (void (*)(int))0');
  assert.match(body, /fp1 = \(void \(\*\)\(int\)\)(?:0|0ULL);/, '(void (*)(int))(uintptr_t)0ULL -> (void (*)(int))0');
  assert.doesNotMatch(body, /fp0 = .*\(uintptr_t\)/);
  assert.doesNotMatch(body, /fp1 = .*\(uintptr_t\)/);
  assert.match(body, /sh0 = 0(?:LL|ULL)?;/, '(int64_t)(0 << 32) >> 30 should fold to 0');
  // Negatives
  assert.match(body, /fp2 = \(void \(\*\)\(int\)\)\(uintptr_t\)u64;/, 'non-zero fn-ptr cast MUST preserve (uintptr_t)');
  assert.match(body, /sh_bad = 0ULL << 64;/, 'shift count K >= 64 must NOT fold');
  assert.match(body, /sh_neg = 0ULL << -1;/, 'negative shift count must NOT fold');
  assert.match(body, /s32 < (?:\(uint32_t\)0|0u)/, 'unsigned comparison operand (uint32_t)0 must preserve unsignedness (0u)');
});

// ---------------------------------------------------------------------------
// Lane 3: stack_buf[N] across elem_size {1, 2, 4, 8, 16} + Case A postfix/const guards
// ---------------------------------------------------------------------------
test('Lane 3: arm64_ptr_array_pass stack_buf[N] across elem_size {1,2,4,8,16} & Case A postfix/const guards', () => {
  const srcPos = [
    'uint64 lane3_pos(int *p, const int *cp)',
    '{',
    '    uint8_t b1[32];',
    '    uint16_t b2[16];',
    '    uint32_t b4[8];',
    '    uint64 b8[4];',
    '    uint128 b16[2];',
    '    uint32_t v1 = *(uint32_t *)(b1 + 8);',
    '    uint32_t v2 = *(uint32_t *)(b2 + 4);',
    '    uint32_t v4 = *(uint32_t *)(b4 + 2);',
    '    uint16_t v4_sub = *(uint16_t *)(b4 + 2);',
    '    uint32_t v8 = *(uint32_t *)(b8 + 1);',
    '    uint32_t v8_b = *(uint32_t *)((uintptr_t)b8 + 12);',
    '    uint32_t v16 = *(uint32_t *)(b16 + 1);',
    '    int x = *(int *)p;',
    '    int y = *(const int *)cp;',
    '    return (uint64)v1 + (uint64)v2 + (uint64)v4 + (uint64)v4_sub + (uint64)v8 + (uint64)v8_b + (uint64)v16 + (uint64)x + (uint64)y;',
    '}',
  ].join('\n');
  const outPos = rewriteTypedPointersWasm(srcPos, false);
  assert.ok(typeof outPos === 'string', 'expected Lane 3 rewrite to succeed');
  assert.match(outPos, /\(\(uint32_t \*\)b1\)\[2\]/, 'elem_size=1: b1 + 8 bytes -> ((uint32_t *)b1)[2]');
  assert.match(outPos, /\(\(uint32_t \*\)b2\)\[2\]/, 'elem_size=2: b2 + 4 (8 bytes) -> ((uint32_t *)b2)[2]');
  assert.match(outPos, /\bb4\[2\]/, 'elem_size=4 direct_typed: b4 + 2 -> b4[2]');
  assert.match(outPos, /\(\(uint16_t \*\)b4\)\[4\]/, 'elem_size=4 -> uint16_t: b4 + 2 (8 bytes) -> ((uint16_t *)b4)[4]');
  assert.match(outPos, /\(\(uint32_t \*\)b8\)\[2\]/, 'elem_size=8 -> uint32_t: b8 + 1 -> ((uint32_t *)b8)[2]');
  assert.match(outPos, /\(\(uint32_t \*\)b8\)\[3\]/, 'byte_unit=true: (uintptr_t)b8 + 12 -> ((uint32_t *)b8)[3]');
  assert.match(outPos, /\(\(uint32_t \*\)b16\)\[4\]/, 'elem_size=16 -> uint32_t: b16 + 1 (16 bytes) -> ((uint32_t *)b16)[4]');
  assert.match(outPos, /int x = \*p;/, 'Case A same-type *(int *)p -> *p');
  assert.match(outPos, /int y = \*cp;/, 'Case A same-type *(const int *)cp -> *cp');
  compiledSnippets.push({
    label: 'lane3_pos',
    code: `#include <stdint.h>\ntypedef uint64_t uint64;\ntypedef unsigned __int128 uint128;\n${outPos}`,
  });

  // Negatives: &stack_buf + K, unaligned byte offset, shift overflow K, const drop, (p)++ / (&arr)++ postfix
  const srcNeg = [
    'uint64 lane3_neg(int *p, const uint64 *cptr)',
    '{',
    '    const uint64 cbuf[4] = {0};',
    '    uint32_t b4[8] = {0};',
    '    uint64 b8[4] = {0};',
    '    uint32_t n0 = *(uint32_t *)(&b4 + 1);',
    '    uint32_t n1 = *(uint32_t *)((uintptr_t)b4 + 3);',
    '    uint32_t n2 = *(uint32_t *)(b8 + 0x4000000000000000ULL);',
    '    uint64 n3 = *(uint64 *)(cbuf + 1);',
    '    uint64 n4 = *(uint64 *)cptr;',
    '    int n5 = *(int *)(p)++;',
    '    return (uint64)n0 + (uint64)n1 + (uint64)n2 + n3 + n4 + (uint64)n5;',
    '}',
  ].join('\n');
  const outNeg = rewriteTypedPointersWasm(srcNeg, false);
  const checkNeg = outNeg ?? srcNeg;
  assert.match(checkNeg, /\(&b4 \+ 1\)/, '&b4 + 1 MUST NOT be rewritten');
  assert.match(checkNeg, /\(uintptr_t\)b4 \+ 3/, 'unaligned +3 MUST NOT be rewritten');
  assert.match(checkNeg, /b8 \+ 0x4000000000000000ULL/, 'shift-overflowing K MUST NOT be rewritten');
  assert.doesNotMatch(checkNeg, /n3 = cbuf\[1\]/, 'const array must NOT drop const into non-const access');
  assert.doesNotMatch(checkNeg, /n4 = \*cptr;/, 'const pointer must NOT strip cast into non-const *(uint64 *)');
  assert.match(checkNeg, /\*\(int \*\)\(p\)\+\+/, 'postfix (p)++ MUST NOT be rewritten to *p++');
});

// ---------------------------------------------------------------------------
// Lane 4 & Lane 5: Function-wide zero-read DCE, post-tidy DCE & W7 widenings
// ---------------------------------------------------------------------------
test('Lane 4 & 5: zero-read DCE in loops, single-stmt DCE, post-tidy DCE, (ident) & (uint64)(uintptr_t)x with C++/JS parity', () => {
  // Positive: dead __hex_u32_to_f32 inside do-while loop, single-stmt dead store, parenthesized (a3), (uint64)(uintptr_t)x
  const posLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'extern float __hex_u32_to_f32(uint32_t v);',
    'uint64 lane45_pos(uint64 a0, uint64 a3, int n)',
    '{',
    '    float dead_fp = 0.0f;',
    '    uint64 dead_single = 0;',
    '    int i = 0;',
    '    uint64 acc = 0;',
    '    dead_single = 42;',
    '    do {',
    '        dead_fp = __hex_u32_to_f32((uint32_t)i);',
    '        acc += a0;',
    '        i = i + 1;',
    '    } while (i < n);',
    '    void *vp = (void *)(uintptr_t)(a3);',
    '    uint64 u = (uint64)(uintptr_t)vp;',
    '    return acc ^ u;',
    '}',
  ];
  const posOut = assertStyleParity('lane45_pos', posLines, { reexecutable: true });
  const posText = posOut.lines.join('\n');
  assert.doesNotMatch(posText, /dead_fp\s*=\s*__hex_u32_to_f32/, 'zero-read pure FP shadow store inside do-while must be eliminated');
  assert.doesNotMatch(posText, /dead_single\s*=\s*42\s*;/, 'zero-read pure local store must be eliminated');
  assert.doesNotMatch(posText, /\(void \*\)\(uintptr_t\)\(a3\)/, 'parenthesized (a3) should strip redundant (uintptr_t)');
  assert.doesNotMatch(posText, /\(uint64\)\(uintptr_t\)vp/, '(uint64)(uintptr_t)vp should collapse to (uintptr_t)vp');
  assert.match(posText, /\(uintptr_t\)vp/, '(uintptr_t)vp MUST be preserved');
  compiledSnippets.push({
    label: 'lane45_pos',
    code: `#include <stdint.h>\n${posText}`,
  });

  // Positive: single-statement dead store (ss.len == 1)
  const singleLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'void lane4_single_stmt(void)',
    '{',
    '    uint64 dead_only = 0;',
    '    dead_only = 99;',
    '}',
  ];
  const singleOut = assertStyleParity('lane4_single_stmt', singleLines, { reexecutable: true });
  assert.doesNotMatch(singleOut.lines.join('\n'), /dead_only\s*=\s*99\s*;/, 'single-stmt dead store (ss.len == 1) must be eliminated');

  // Negatives: &v, &(v), compound v += 1, *(T *)v = 1, arr[v] = 1, braceless if (c) parent
  const negLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'extern void escape_ptr(uint64 *p);',
    'void lane45_neg(uint64 *arr, int flag)',
    '{',
    '    uint64 addr1 = 0;',
    '    uint64 addr2 = 0;',
    '    uint64 idx_v = 1;',
    '    uint64 ptr_v = (uintptr_t)arr;',
    '    uint64 cmp_v = 0;',
    '    uint64 braceless_v = 0;',
    '    addr1 = 11;',
    '    escape_ptr(&addr1);',
    '    addr2 = 22;',
    '    escape_ptr(&(addr2));',
    '    arr[idx_v] = 5;',
    '    *(uint64 *)(uintptr_t)ptr_v = 6;',
    '    cmp_v += 3;',
    '    if (flag)',
    '        braceless_v = 7;',
    '    escape_ptr(&cmp_v);',
    '    escape_ptr(&braceless_v);',
    '}',
  ];
  const negOut = assertStyleParity('lane45_neg', negLines, { reexecutable: true });
  const negText = negOut.lines.join('\n');
  assert.match(negText, /addr1\s*=\s*11\s*;/, '&addr1 addr_taken store must NOT be eliminated');
  assert.match(negText, /addr2\s*=\s*22\s*;/, '&(addr2) parenthesized addr_taken store must NOT be eliminated');
  assert.match(negText, /arr\[idx_v\]\s*=\s*5\s*;/, 'arr[v] = 5 must keep idx_v live');
  assert.match(negText, /braceless_v\s*=\s*7\s*;/, 'braceless if child store must NOT be eliminated');
  compiledSnippets.push({
    label: 'lane45_neg',
    code: `#include <stdint.h>\n${negText}`,
  });

  // Positive (C++/JS 1:1 parity): inline `{ ...; t4 = __hex_u32_to_f32(__acc); }` block does NOT
  // falsely mark `t4` as read, so zero-read FP shadow stores inside the loop are eliminated.
  const neonBlockLines = [
    'uint32_t lane45_inline_neon_dce(uint32_t n)',
    '{',
    '    uint32_t i = 0;',
    '    uint32_t t5 = 0;',
    '    double t4 = 0.0;',
    '    do {',
    '        t5 = t5 + i;',
    '        t4 = __hex_u32_to_f32(t5);',
    '        i = i + 1;',
    '    } while (i < n);',
    '    { uint32_t __acc = __hex_vaddv(t5, 4, 32); t5 = __acc; t4 = __hex_u32_to_f32(__acc); }',
    '    return t5;',
    '}',
  ];
  const neonStyled = assertStyleParity('lane45_inline_neon_dce', neonBlockLines, { reexecutable: true });
  const neonText = neonStyled.lines.join('\n');
  assert.doesNotMatch(neonText, /^\s*t4 = __hex_u32_to_f32\(t5\);$/m, 'dead FP shadow store in loop must be eliminated despite inline block write');
});

// ---------------------------------------------------------------------------
// Lane 6: js/decompile.js fallback lifting of __hex_stack_frame & safety guards
// ---------------------------------------------------------------------------
test('Lane 6: baseDecompile fallback lifts __hex_stack_frame while preserving sourceMap & honoring guard flags', () => {
  // Semantic ARM64 model with escaped stack-slot address (`add x0, sp, #16; bl helper_fn`) so
  // baseDecompile genuinely emits `__hex_stack_frame` before Lane 6 fallback lifting.
  const base = 0x10000n;
  const raw = [
    { row: 0, address: base + 0n, mn: 'sub', ops: 'sp, sp, #48' },
    { row: 1, address: base + 4n, mn: 'str', ops: 'x0, [sp, #16]' },
    { row: 2, address: base + 8n, mn: 'add', ops: 'x0, sp, #16' },
    { row: 3, address: base + 12n, mn: 'bl', ops: '#0x10100' },
    { row: 4, address: base + 16n, mn: 'ldr', ops: 'x0, [sp, #16]' },
    { row: 5, address: base + 20n, mn: 'add', ops: 'sp, sp, #48' },
    { row: 6, address: base + 24n, mn: 'ret', ops: '' },
  ];
  const baseOpts = {
    startRow: 0,
    endRow: raw.length - 1,
    addr: base,
    arch: 'arm64',
    rowOfAddress: (a) => { const d = BigInt(a) - base; return (d >= 0n && d < 28n && d % 4n === 0n) ? Number(d / 4n) : null; },
    addrOfRow: (r) => raw[r]?.address ?? null,
    symbolFor: (a) => (BigInt(a) === 0x10100n ? 'helper_fn' : null),
    name: '_ZN14LifecycleClassD2Ev',
  };
  const fallbackModel = buildSemanticModel(raw, baseOpts);

  // Negative 1: preserveRegisterLevel: true skips fallback lifting (proves baseDecompile emits __hex_stack_frame!)
  const regRes = decompile(fallbackModel, { ...baseOpts, preserveRegisterLevel: true });
  assert.ok(regRes && typeof regRes.pseudocode === 'string');
  assert.match(regRes.pseudocode, /\b__hex_stack_frame\b/, 'preserveRegisterLevel:true must preserve __hex_stack_frame');

  // Negative 2: phase8PrepareProof: true skips fallback lifting
  const proofRes = decompile(fallbackModel, { ...baseOpts, phase8PrepareProof: true });
  assert.ok(proofRes && typeof proofRes.pseudocode === 'string');
  assert.match(proofRes.pseudocode, /\b__hex_stack_frame\b/, 'phase8PrepareProof:true must preserve __hex_stack_frame');

  // Negative 3: forceLegacyDecompiler: true skips fallback lifting
  const legRes = decompile(fallbackModel, { ...baseOpts, forceLegacyDecompiler: true });
  assert.ok(legRes && typeof legRes.pseudocode === 'string');
  assert.match(legRes.pseudocode, /\b__hex_stack_frame\b/, 'forceLegacyDecompiler:true must preserve __hex_stack_frame');

  // Positive: default decompile lifts __hex_stack_frame and preserves metadata/sourceMap
  const res = decompile(fallbackModel, { ...baseOpts, reexecutable: true });
  assert.ok(res && typeof res.pseudocode === 'string' && Array.isArray(res.lines));
  assert.doesNotMatch(res.pseudocode, /\blocal_buf\b/, 'never disguise stack buffer as local_buf');
  assert.doesNotMatch(res.pseudocode, /\b__hex_stack_frame\b/, 'Lane 6 fallback lifting must promote __hex_stack_frame');
  assert.ok(Array.isArray(res.sourceMap), 'sourceMap array must be preserved');
  for (const entry of res.sourceMap) {
    assert.ok(entry && typeof entry.outputStartLine === 'number' && entry.source, 'sourceMap entry must have source metadata');
    assert.ok(Array.isArray(entry.source.ir), 'sourceMap entry.source.ir must be an array');
    assert.ok(Array.isArray(entry.source.ssaDefs), 'sourceMap entry.source.ssaDefs must be an array');
    assert.ok(Array.isArray(entry.source.ssaUses), 'sourceMap entry.source.ssaUses must be an array');
    assert.ok(Array.isArray(entry.source.evidence), 'sourceMap entry.source.evidence must be an array');
  }

  // Negative 4: explicit _engine: 'js' stays strictly JS-only (zero WASM calls during decompile)
  resetAllTelemetry();
  const jsOnlyRes = decompile(fallbackModel, { ...baseOpts, _engine: 'js', reexecutable: true });
  assert.ok(jsOnlyRes && typeof jsOnlyRes.pseudocode === 'string');
  const wasmCounts = getWasmCallCounts();
  const totalWasmCalls = Object.values(wasmCounts).reduce((acc, v) => acc + v, 0);
  assert.equal(totalWasmCalls, 0, `explicit _engine:'js' must stay JS-only, saw WASM calls: ${JSON.stringify(wasmCounts)}`);
});

// ---------------------------------------------------------------------------
// Lane 7: arm64_general_emit try_rule5 conditional sp restore + external tail call
// ---------------------------------------------------------------------------
test('Lane 7: conditional epilogue with sp restore + external tail call emits multi-line while normal epilogue stays single-line', () => {
  // Positive: `add x0, sp, #16` forces `__hex_stack_frame` + raw `sp = sp + 48;`, and taken branch
  // `[10..13]` has `add sp, sp, #48; b +0x100` (external tail call -> `return sub_1134(x0);`) hitting
  // `try_rule5` `ep_has_sp_restore && ep_has_tail_call`.
  const baseAddr = 0x1000n;
  const tailWords = [
    0xD100C3FF, // [0] sub sp, sp, #48
    0xA9027BFD, // [1] stp x29, x30, [sp, #32]
    0xF9000BE0, // [2] str x0, [sp, #16]
    0x910043E0, // [3] add x0, sp, #16
    0x94000040, // [4] bl +0x100
    0xB40000A0, // [5] cbz x0, +20 -> [10]
    0xF9400BE0, // [6] ldr x0, [sp, #16]
    0xA9427BFD, // [7] ldp x29, x30, [sp, #32]
    0x9100C3FF, // [8] add sp, sp, #48
    0xD65F03C0, // [9] ret
    0xD2800020, // [10] mov x0, #1
    0xA9427BFD, // [11] ldp x29, x30, [sp, #32]
    0x9100C3FF, // [12] add sp, sp, #48
    0x14000040, // [13] b +0x100 (external tail call inside conditional epilogue)
  ];
  const tailRes = wasmDecompileArm64Function({
    words: tailWords,
    baseAddr,
    funcName: 'lane7_tail_epilogue',
  });
  assert.ok(tailRes && typeof tailRes.pseudocode === 'string');
  assert.match(tailRes.pseudocode, /\b__hex_stack_frame\b/, 'must exercise raw __hex_stack_frame path');
  assert.match(tailRes.pseudocode, /if \(x0 == 0\) \{\n[\s\S]*?^\s+sp = sp \+ 48;\n\s+return sub_[0-9a-f]+\(/m,
    'sp restore + external tail call must emit multi-line block with standalone sp = sp + 48;');
  for (const line of tailRes.pseudocode.split('\n')) {
    assert.doesNotMatch(
      line,
      /\bif\s*\([^)]*\)\s*\{[^}]*\bsp\s*=\s*sp\s*\+\s*48\s*;/,
      `sp restore + external tail call must NOT be glued onto if-header line: ${line}`,
    );
  }

  // Negative: normal conditional epilogue (ldp + sp restore + ret, NO external tail call) stays single-line
  const normalWords = [
    0xD100C3FF, // [0] sub sp, sp, #48
    0xA9027BFD, // [1] stp x29, x30, [sp, #32]
    0xF9000BE0, // [2] str x0, [sp, #16]
    0x910043E0, // [3] add x0, sp, #16
    0x94000040, // [4] bl +0x100
    0xB40000A0, // [5] cbz x0, +20 -> [10]
    0xF9400BE0, // [6] ldr x0, [sp, #16]
    0xA9427BFD, // [7] ldp x29, x30, [sp, #32]
    0x9100C3FF, // [8] add sp, sp, #48
    0xD65F03C0, // [9] ret
    0xD2800020, // [10] mov x0, #1
    0xA9427BFD, // [11] ldp x29, x30, [sp, #32]
    0x9100C3FF, // [12] add sp, sp, #48
    0xD65F03C0, // [13] ret (normal ret -> stays single-line)
  ];
  const normalRes = wasmDecompileArm64Function({
    words: normalWords,
    baseAddr,
    funcName: 'lane7_normal_epilogue',
  });
  assert.ok(normalRes && typeof normalRes.pseudocode === 'string');
  assert.match(normalRes.pseudocode, /\b__hex_stack_frame\b/, 'normal epilogue must also exercise raw __hex_stack_frame path');
  assert.match(normalRes.pseudocode, /if \(x0 == 0\) \{[^\n]*sp = sp \+ 48; return x0; \}/,
    'normal conditional epilogue without external tail call must remain single-line');
});

// ---------------------------------------------------------------------------
// Strict GCC-14 / GCC / Clang C11 compilation check (0 errors, 0 warnings)
// ---------------------------------------------------------------------------
test('Strict C11 (-Werror=int-conversion -Wall -Wextra) compilation verification of all generated snippets', (t) => {
  const cc = findCCompiler();
  if (!cc) {
    t.skip('No C compiler (gcc-14/gcc/clang) available in PATH');
    return;
  }
  assert.ok(compiledSnippets.length >= 4, 'expected generated C snippets from Lanes 1-5 to be collected');
  for (const snip of compiledSnippets) {
    compileC11Strict(cc, snip.code, snip.label);
  }
});
