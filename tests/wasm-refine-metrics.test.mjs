import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  rewriteTypedPointersWasm,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';
import { idaStyleLines, liftReexecutableText } from '../js/decompiler/ida-style.js';
import { structureLoops } from '../js/decompiler/ida-structure.js';
import { tidyExpressions } from '../js/decompiler/ida-expr.js';
import { tidyExpressionsWasm } from '../js/decompiler/ida-expr-wasm-bridge.js';
import { promoteStackSlots } from '../js/decompiler/ida-frame.js';
import { resetAllTelemetry, getFallbackCounts } from '../js/core/wasm-telemetry.js';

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

function recsFromStructLines(lines) {
  return lines.map((line, idx) => {
    if (line === '') {
      return { src: { row: idx }, indent: 0, code: '', lits: [], cmt: '', kind: 'blank', blank: true, removed: false };
    }
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    return {
      src: { row: idx },
      indent,
      code: m[2],
      lits: [],
      cmt: '',
      kind: 'stmt',
      blank: false,
      removed: false,
    };
  });
}

function fmtRecs(recs) {
  if (!recs) return null;
  return recs.map((r) => (r.blank ? '' : `${'    '.repeat(r.indent)}${r.code}`)).join('\n');
}

function assertStructParity(label, lines) {
  const jsOut = structureLoops(recsFromStructLines(lines), { _engine: 'js' });
  resetAllTelemetry();
  const wasmOut = structureLoops(recsFromStructLines(lines), { _engine: 'wasm' });
  const fb = getFallbackCounts();
  const structFbs = Object.entries(fb).filter(([k]) => k.startsWith('ida_structure'));
  assert.equal(structFbs.length, 0, `${label}: unexpected WASM fallback ${JSON.stringify(structFbs)}`);
  assert.equal(fmtRecs(wasmOut), fmtRecs(jsOut), `${label}: WASM structureLoops diverged from JS`);
  return fmtRecs(wasmOut);
}

function makeFrameBody(lines, baseIndent = 1) {
  return lines.map((line) => {
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = baseIndent + Math.floor(m[1].length / 2);
    const code = m[2];
    return {
      indent,
      code,
      lits: [],
      cmt: '',
      kind: /^(?:uint8_t\s+__hex_stack_frame|uint64\s+sp\s*=|uint|int|float|double|char|size_t|uintptr_t)\b/.test(code) ? 'decl' : 'stmt',
      blank: code.length === 0,
      removed: false,
    };
  });
}

function normFrameRecs(arr) {
  if (arr == null) return null;
  return arr.map((r) => {
    const o = { indent: r.indent, code: r.code, cmt: r.cmt ?? '', kind: r.kind, blank: !!r.blank, removed: !!r.removed };
    if ('frameSlot' in r) o.frameSlot = r.frameSlot;
    return o;
  });
}

function assertFrameParity(label, lines, options = {}) {
  const rJs = promoteStackSlots(makeFrameBody(lines), 1, { ...options, _engine: 'js', reexecutable: true });
  resetAllTelemetry();
  const rWasm = promoteStackSlots(makeFrameBody(lines), 1, { ...options, _engine: 'wasm', reexecutable: true });
  const fb = getFallbackCounts();
  const frameFbs = Object.entries(fb).filter(([k]) => k.startsWith('ida_frame_promote'));
  assert.equal(frameFbs.length, 0, `${label}: unexpected WASM fallback ${JSON.stringify(frameFbs)}`);
  assert.deepStrictEqual(normFrameRecs(rWasm), normFrameRecs(rJs), `${label}: WASM promoteStackSlots diverged from JS`);
  return rWasm;
}

const compiledSnippets = [];

// ---------------------------------------------------------------------------
// Lane 1: Post-tidy (T *)(uintptr_t)x stripping & contiguous memcpy coalescing
// ---------------------------------------------------------------------------
test('Lane 1: (T *)(uintptr_t)x stripping positive & negative cases with C++/JS 1:1 parity', () => {
  const posLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT64_TYPE__ int64_t;',
    'uint64 lane1_uintptr_pos(uint64 a0, int *a1, int64_t a2)',
    '{',
    '    int local_x = 7;',
    '    int *p0 = (int *)(uintptr_t)0;',
    '    int *p1 = (int *)(uintptr_t)a0;',
    '    char *p2 = (char *)(uintptr_t)a1;',
    '    int *p3 = (int *)(uintptr_t)&local_x;',
    '    int *p4 = (int *)(uintptr_t)(a0 + 8);',
    '    int *p5 = (int *)(uintptr_t)a2;',
    '    return (uintptr_t)p0 ^ (uintptr_t)p1 ^ (uintptr_t)p2 ^ (uintptr_t)p3 ^ (uintptr_t)p4 ^ (uintptr_t)p5;',
    '}',
  ];
  const posOut = assertStyleParity('lane1_uintptr_pos', posLines, { reexecutable: true });
  const posText = posOut.lines.join('\n');
  assert.doesNotMatch(posText, /\(int \*\)\(uintptr_t\)0\b/, 'should strip (uintptr_t) on literal 0');
  assert.doesNotMatch(posText, /\(int \*\)\(uintptr_t\)a0\b/, 'should strip (uintptr_t) on uint64');
  assert.doesNotMatch(posText, /\(char \*\)\(uintptr_t\)a1\b/, 'should strip (uintptr_t) on typed ptr');
  assert.doesNotMatch(posText, /\(int \*\)\(uintptr_t\)&local_x\b/, 'should strip (uintptr_t) on &var');
  assert.doesNotMatch(posText, /\(int \*\)\(uintptr_t\)\(a0 \+ 8\)/, 'should strip (uintptr_t) on (u64 + 8)');
  assert.doesNotMatch(posText, /\(int \*\)\(uintptr_t\)a2\b/, 'should strip (uintptr_t) on int64_t');
  // Standalone pointer->int conversions MUST keep (uintptr_t)
  assert.match(posText, /\(uintptr_t\)p1\b/, 'standalone (uintptr_t)p MUST be preserved');
  compiledSnippets.push({
    label: 'lane1_uintptr_pos',
    code: `#include <stdint.h>\n${posText}`,
  });

  const negLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'struct S { uint32_t f; };',
    'extern uint32_t helper_u32(void);',
    'uint64 lane1_uintptr_neg(uint32_t u32, uint32_t *arr, struct S *s, void *vp, double d)',
    '{',
    '    int *q0 = (int *)(uintptr_t)u32;',
    '    int *q1 = (int *)(uintptr_t)arr[0];',
    '    int *q2 = (int *)(uintptr_t)s->f;',
    '    int *q3 = (int *)(uintptr_t)helper_u32();',
    '    int *q4 = (int *)(uintptr_t)((uintptr_t)vp + 8);',
    '    int *q5 = (int *)(uintptr_t)((uint64)u32 + (uint64)d);',
    '    uint64 standalone = (uintptr_t)vp;',
    '    return standalone ^ (uintptr_t)q0 ^ (uintptr_t)q1 ^ (uintptr_t)q2 ^ (uintptr_t)q3 ^ (uintptr_t)q4 ^ (uintptr_t)q5;',
    '}',
  ];
  const negOut = assertStyleParity('lane1_uintptr_neg', negLines, { reexecutable: true });
  const negText = negOut.lines.join('\n');
  assert.match(negText, /\(int \*\)\(uintptr_t\)u32\b/, '32-bit int MUST keep (uintptr_t)');
  assert.match(negText, /\(int \*\)\(uintptr_t\)arr\[0\]/, 'postfix arr[0] MUST keep (uintptr_t)');
  assert.match(negText, /\(int \*\)\(uintptr_t\)s->f\b/, 'postfix s->f MUST keep (uintptr_t)');
  assert.match(negText, /\(int \*\)\(uintptr_t\)helper_u32\(\)/, 'postfix fn() MUST keep (uintptr_t)');
  assert.match(negText, /\(uintptr_t\)vp\b/, 'standalone uint64 = (uintptr_t)vp MUST keep (uintptr_t)');
  compiledSnippets.push({
    label: 'lane1_uintptr_neg',
    code: `#include <stdint.h>\n${negText}`,
  });

  // Explicit guard verification for invalid-C11 void* arithmetic and float/double rhs (must keep (uintptr_t))
  const guardLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 lane1_uintptr_void_float_guard(void *vp, const void *cvp, uint64 u64, double d)',
    '{',
    '    int *g0 = (int *)(uintptr_t)(vp + 8);',
    '    int *g1 = (int *)(uintptr_t)(cvp + 8);',
    '    int *g2 = (int *)(uintptr_t)(u64 + d);',
    '    return (uintptr_t)g0 ^ (uintptr_t)g1 ^ (uintptr_t)g2;',
    '}',
  ];
  const guardOut = assertStyleParity('lane1_uintptr_void_float_guard', guardLines, { reexecutable: true, tidyExpressions: false });
  const guardText = guardOut.lines.join('\n');
  assert.match(guardText, /\(int \*\)\(uintptr_t\)\(vp \+ 8\)/, 'void * + 8 MUST keep (uintptr_t)');
  assert.match(guardText, /\(int \*\)\(uintptr_t\)\(cvp \+ 8\)/, 'const void * + 8 MUST keep (uintptr_t)');
  assert.match(guardText, /\(int \*\)\(uintptr_t\)\(u64 \+ d\)/, 'float/double rhs MUST keep (uintptr_t)');
});

test('Lane 1: contiguous struct-copy memcpy coalescing positive & negative cases with <string.h> auto-include', () => {
  const posLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'void lane1_memcpy_pos(const uint8_t *src)',
    '{',
    '    uint64 stack_buf[4];',
    '    *(uint64 *)((uintptr_t)stack_buf + 0) = *(uint64 *)((uintptr_t)src + 0);',
    '    *(uint64 *)((uintptr_t)stack_buf + 8) = *(uint64 *)((uintptr_t)src + 8);',
    '    *(uint64 *)((uintptr_t)stack_buf + 16) = *(uint64 *)((uintptr_t)src + 16);',
    '    sink_buf(stack_buf);',
    '}',
  ];
  const posOut = assertStyleParity('lane1_memcpy_pos', posLines, { reexecutable: true });
  const posText = posOut.lines.join('\n');
  assert.match(posText, /\bmemcpy\s*\(/, 'expected >= 16B disjoint contiguous copy to coalesce into memcpy');
  assert.match(posText, /\b24\b/, 'expected 24-byte total copy size');

  const lifted = liftReexecutableText(posLines.join('\n'));
  assert.match(typeof lifted === 'string' ? lifted : lifted.code, /#include <string\.h>/, 'liftReexecutableText must auto-include <string.h> for memcpy');
  compiledSnippets.push({
    label: 'lane1_memcpy_pos',
    code: `#include <stdint.h>\n#include <string.h>\nextern void sink_buf(void *);\n${posText}`,
  });

  // Negative 1: two arbitrary pointer parameters (may alias -> MUST NOT coalesce to memcpy)
  const aliasLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'void lane1_memcpy_alias_neg(uint8_t *dst, const uint8_t *src)',
    '{',
    '    *(uint64 *)((uintptr_t)dst + 0) = *(uint64 *)((uintptr_t)src + 0);',
    '    *(uint64 *)((uintptr_t)dst + 8) = *(uint64 *)((uintptr_t)src + 8);',
    '}',
  ];
  const aliasOut = assertStyleParity('lane1_memcpy_alias_neg', aliasLines, { reexecutable: true });
  assert.doesNotMatch(aliasOut.lines.join('\n'), /\bmemcpy\s*\(/, 'aliasing pointer params must NOT coalesce to memcpy');

  // Negative 2: non-contiguous offsets (0 and 16 -> gap at 8)
  const gapLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'void lane1_memcpy_gap_neg(const uint8_t *src)',
    '{',
    '    uint64 stack_buf[4];',
    '    *(uint64 *)((uintptr_t)stack_buf + 0) = *(uint64 *)((uintptr_t)src + 0);',
    '    *(uint64 *)((uintptr_t)stack_buf + 16) = *(uint64 *)((uintptr_t)src + 16);',
    '    sink_buf(stack_buf);',
    '}',
  ];
  const gapOut = assertStyleParity('lane1_memcpy_gap_neg', gapLines, { reexecutable: true });
  assert.doesNotMatch(gapOut.lines.join('\n'), /\bmemcpy\s*\(/, 'non-contiguous offsets must NOT coalesce to memcpy');

  // Negative 3: < 16B total (only 8 bytes)
  const smallLines = [
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'void lane1_memcpy_small_neg(const uint8_t *src)',
    '{',
    '    uint32_t stack_buf[4];',
    '    *(uint32_t *)((uintptr_t)stack_buf + 0) = *(uint32_t *)((uintptr_t)src + 0);',
    '    *(uint32_t *)((uintptr_t)stack_buf + 4) = *(uint32_t *)((uintptr_t)src + 4);',
    '    sink_buf(stack_buf);',
    '}',
  ];
  const smallOut = assertStyleParity('lane1_memcpy_small_neg', smallLines, { reexecutable: true });
  assert.doesNotMatch(smallOut.lines.join('\n'), /\bmemcpy\s*\(/, '< 16B copy must NOT coalesce to memcpy');

  // Negative 4: typed pointer arithmetic stride (dst_buf + 8 is +64 bytes, NOT +8 bytes -> must NOT coalesce)
  const strideLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'extern void sink_buf(void *);',
    'void lane1_memcpy_stride_neg(const uint64 *src)',
    '{',
    '    uint64 dst_buf[16];',
    '    *(uint64 *)(dst_buf + 0) = *(uint64 *)(src + 0);',
    '    *(uint64 *)(dst_buf + 8) = *(uint64 *)(src + 8);',
    '    sink_buf(dst_buf);',
    '}',
  ];
  const strideOut = assertStyleParity('lane1_memcpy_stride_neg', strideLines, { reexecutable: true });
  assert.doesNotMatch(strideOut.lines.join('\n'), /\bmemcpy\s*\(/, 'non-contiguous typed stride (+0 and +8*8=64) must NOT coalesce to memcpy');

  // Ensure #include <string.h> is inserted when only memset has an extern prototype and memcpy is introduced
  const memsetOnlyLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'extern void *memset(void *, int, unsigned long);',
    'extern void sink_buf(void *);',
    'void lane1_memcpy_header_check(const uint8_t *src)',
    '{',
    '    uint64 stack_buf[4];',
    '    *(uint64 *)((uintptr_t)stack_buf + 0) = *(uint64 *)((uintptr_t)src + 0);',
    '    *(uint64 *)((uintptr_t)stack_buf + 8) = *(uint64 *)((uintptr_t)src + 8);',
    '    sink_buf(stack_buf);',
    '}',
  ];
  const liftedHeader = liftReexecutableText(memsetOnlyLines.join('\n'));
  assert.match(liftedHeader.code, /\bmemcpy\s*\(/, 'expected memcpy coalescing');
  assert.match(liftedHeader.code, /#\s*include\s*<string\.h>/, 'must insert #include <string.h> even when extern memset prototype exists');
});

// ---------------------------------------------------------------------------
// Lane 2: Expression AST cast elimination (ida_expr_tidy & ida-expr.js)
// ---------------------------------------------------------------------------
test('Lane 2: ida_expr AST cast elimination & safety guards with C++/JS 1:1 parity', () => {
  const { wasmIn } = assertExprParity('lane2_expr_casts', {
    sigCode: 'uint64 lane2_fn(uint64 u64, uint32_t u32, int *p, void *vp)',
    ret: 'uint64',
    params: new Map([
      ['u64', 'uint64'],
      ['u32', 'uint32_t'],
      ['p', 'int *'],
      ['vp', 'void *'],
    ]),
    reexecutable: true,
    lines: [
      { code: 'int *a;', isDecl: true },
      { code: 'int *b;', isDecl: true },
      { code: 'int *c;', isDecl: true },
      { code: 'int *d;', isDecl: true },
      { code: 'uint64 u;', isDecl: true },
      { code: 'void (*fp)(void);', isDecl: true },
      'a = (int *)(uintptr_t)u64;',
      'b = (int *)(uintptr_t)0;',
      'c = (int *)(uintptr_t)(uint64)u32;',
      'd = (int *)(uintptr_t)u32;',
      'u = (uint64)(uintptr_t)p;',
      'fp = (void (*)(void))(uintptr_t)u64;',
      'return u ^ (uintptr_t)a ^ (uintptr_t)b ^ (uintptr_t)c ^ (uintptr_t)d ^ (uintptr_t)fp;',
    ],
  });
  const body = wasmIn.recs.map((r) => r.code).join('\n');
  assert.match(body, /a = \(int \*\)u64;/, 'non-fn-ptr (int *)(uintptr_t)u64 should strip (uintptr_t)');
  assert.match(body, /b = (?:\(int \*\))?0;/, 'non-fn-ptr (int *)(uintptr_t)0 should strip (uintptr_t)');
  assert.match(body, /c = \(int \*\)\(uint64\)u32;/, '(T *)(uintptr_t)(uint64)x32 must stop at (T *)(uint64)x32');
  assert.doesNotMatch(body, /c = \(int \*\)u32;/, 'must never cascade to (int *)u32');
  assert.match(body, /d = \(int \*\)\(uintptr_t\)u32;/, '32-bit u32 must keep (uintptr_t)');
  assert.match(body, /u = \(uintptr_t\)p;/, '(uint64)(uintptr_t)p should collapse to (uintptr_t)p');
  assert.match(body, /fp = \(void \(\*\)\(void\)\)\(uintptr_t\)u64;/, 'fn-ptr cast must preserve (uintptr_t)');
});

// ---------------------------------------------------------------------------
// Lane 3: Conditional back-edge do-while structuring (Forms 1, 2, 3 + guards)
// ---------------------------------------------------------------------------
test('Lane 3: Pass 16c conditional back-edge do-while structuring (Forms 1/2/3 + negative guards) with C++/JS parity', () => {
  // Positive Form 1: 1-line `if (cond) goto L;`
  const f1 = assertStructParity('lane3_form1', [
    '    i = 0;',
    'L_loop:',
    '    sum += i;',
    '    i = i + 1;',
    '    if (i < n) goto L_loop;',
    '    return sum;',
  ]);
  assert.ok(f1 && /\b(?:do|for)\b/.test(f1), `Form 1 should structure loop, got:\n${f1}`);
  assert.doesNotMatch(f1, /\bgoto L_loop\b/);

  // Positive Form 2: 2-line `if (cond)\n    goto L;`
  const f2 = assertStructParity('lane3_form2', [
    '    i = 0;',
    'L_loop:',
    '    sum += arr[i];',
    '    i = i + 1;',
    '    if (i < n)',
    '        goto L_loop;',
    '    return sum;',
  ]);
  assert.ok(f2 && /\b(?:do|for)\b/.test(f2), `Form 2 should structure loop, got:\n${f2}`);
  assert.doesNotMatch(f2, /\bgoto L_loop\b/);

  // Positive Form 3: 3-line `if (cond) {\n    goto L;\n}`
  const f3 = assertStructParity('lane3_form3', [
    '    i = 0;',
    'L_loop:',
    '    sum += arr[i];',
    '    i = i + 1;',
    '    if (i < n) {',
    '        goto L_loop;',
    '    }',
    '    return sum;',
  ]);
  assert.ok(f3 && /\b(?:do|for)\b/.test(f3), `Form 3 should structure loop, got:\n${f3}`);
  assert.doesNotMatch(f3, /\bgoto L_loop\b/);

  // Negative 1: trailing `else` on Form 3
  const negElseF3 = assertStructParity('lane3_neg_form3_else', [
    'L_a:',
    '    x = x + 1;',
    '    if (x < 10) {',
    '        goto L_a;',
    '    }',
    '    else {',
    '        x = 0;',
    '    }',
    '    return x;',
  ]);
  assert.ok(negElseF3 === null || /\bgoto L_a\b/.test(negElseF3), 'Form 3 with trailing else must NOT fold into do-while');

  // Negative 2: `else if (cond) goto L;`
  const negElseIf = assertStructParity('lane3_neg_else_if', [
    'L_b:',
    '    x = x + 1;',
    '    if (x == 5) {',
    '        return 5;',
    '    }',
    '    else if (x < 10) goto L_b;',
    '    return x;',
  ]);
  assert.ok(negElseIf === null || /\bgoto L_b\b/.test(negElseIf), 'else if goto must NOT fold into do-while');

  // Negative 3: braceless parent on label & if
  const negBraceless = assertStructParity('lane3_neg_braceless_if', [
    'L_c:',
    '    x = x + 1;',
    '    if (flag)',
    '    if (x < 10) goto L_c;',
    '    return x;',
  ]);
  assert.ok(negBraceless === null || /\bgoto L_c\b/.test(negBraceless), 'braceless parent on if must NOT fold');

  // Negative 3b: braceless parent directly before label L_c2
  const negBracelessLbl = assertStructParity('lane3_neg_braceless_lbl', [
    '    if (flag)',
    'L_c2:',
    '    x = x + 1;',
    '    if (x < 10) goto L_c2;',
    '    return x;',
  ]);
  assert.ok(negBracelessLbl === null || /\bgoto L_c2\b/.test(negBracelessLbl), 'braceless parent on label must NOT fold');

  // Negative 4: mid-line brace_depth < 0
  const negBrace = assertStructParity('lane3_neg_brace_neg', [
    '    if (a) {',
    '    L_d:',
    '        x = x + 1;',
    '    }',
    '    if (x < 10) goto L_d;',
    '    return x;',
  ]);
  assert.ok(negBrace === null || /\bgoto L_d\b/.test(negBrace), 'brace_depth < 0 across body must NOT fold');

  // Negative 5: top-level declaration inside loop body (would lose scope outside loop)
  const negDecl = assertStructParity('lane3_neg_top_decl', [
    'L_e:',
    '    int tmp = x + 1;',
    '    x = tmp;',
    '    if (x < 10) goto L_e;',
    '    return tmp;',
  ]);
  assert.ok(negDecl === null || /\bgoto L_e\b/.test(negDecl), 'top-level decl inside body must NOT fold');

  // Negative 6: inner label jumped from outside
  const negInnerLbl = assertStructParity('lane3_neg_inner_label', [
    '    if (skip) goto L_inner;',
    'L_f:',
    '    x = x + 1;',
    'L_inner:',
    '    y = y + 1;',
    '    if (y < 10) goto L_f;',
    '    return y;',
  ]);
  assert.ok(negInnerLbl === null || /\bgoto L_f\b/.test(negInnerLbl), 'inner label jumped from outside must NOT fold');

  // Negative 7: unscoped `continue;` inside inner `switch` (targets outer loop, NOT new do-while)
  const negSwitchCont = assertStructParity('lane3_neg_switch_continue', [
    '    while (outer) {',
    '    L_g:',
    '        switch (k) {',
    '        case 1:',
    '            continue;',
    '        }',
    '        k = k + 1;',
    '        if (k < 4) goto L_g;',
    '    }',
  ]);
  assert.ok(negSwitchCont === null || /\bgoto L_g\b/.test(negSwitchCont), 'continue inside inner switch must NOT fold');

  // Negative 8: computed goto `&&L`
  const negComputed = assertStructParity('lane3_neg_computed_goto', [
    '    void *tbl = &&L_h;',
    'L_h:',
    '    x = x + 1;',
    '    if (x < 4) goto L_h;',
    '    return (int)(uintptr_t)tbl;',
  ]);
  assert.ok(negComputed === null || /\bgoto L_h\b/.test(negComputed), 'computed goto &&L must NOT fold');
});

// ---------------------------------------------------------------------------
// Lane 4: main_d == 0 negative sp - K frame promotion (positive & negative)
// ---------------------------------------------------------------------------
test('Lane 4: main_d == 0 negative sp - K frame promotion & safety guards with C++/JS 1:1 parity', () => {
  // Positive: _ZN14LifecycleClassD2Ev shape (no sp -= N, only sp - 16 and sp - 8)
  const posRes = assertFrameParity('lane4_neg_sp_pos', [
    'uint8_t __hex_stack_frame[4096] = {0};',
    'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '*(uint64 *)((uintptr_t)(sp) - 16) = a0;',
    '*(uint32_t *)((uintptr_t)(sp) - 8) = 42u;',
    'x8 = *(uint64 *)((uintptr_t)(sp) - 16);',
    'x9 = *(uint32_t *)((uintptr_t)(sp) - 8);',
    'return x8 + x9;',
  ]);
  assert.ok(Array.isArray(posRes), 'expected main_d==0 negative sp-K frame to promote');
  const posText = posRes.map((r) => r.code).join('\n');
  assert.doesNotMatch(posText, /__hex_stack_frame/, 'promoted frame must eliminate __hex_stack_frame');
  assert.doesNotMatch(posText, /\blocal_buf\b/, 'never disguise as local_buf');
  assert.doesNotMatch(posText, /\(\(uintptr_t\)\(sp\)\s*-\s*(?:8|16)\)/, 'negative sp-K accesses must be promoted');

  // Negative 1: key >= 0 / _start raw sp escape
  const negZero = assertFrameParity('lane4_neg_key_ge_0', [
    'uint8_t __hex_stack_frame[4096] = {0};',
    'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '*(uint64 *)((uintptr_t)(sp) - 16) = a0;',
    'x0 = *(uint64 *)(uintptr_t)sp;',
    'return x0;',
  ]);
  assert.equal(negZero, null, 'key >= 0 access must bail out without promotion');

  // Negative 2: key + w > 0 (straddling offset 0: sp - 4 with 8-byte store)
  const negStraddle = assertFrameParity('lane4_neg_straddle_0', [
    'uint8_t __hex_stack_frame[4096] = {0};',
    'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '*(uint64 *)((uintptr_t)(sp) - 4) = a0;',
    'x0 = *(uint64 *)((uintptr_t)(sp) - 4);',
    'return x0;',
  ]);
  assert.equal(negStraddle, null, 'access straddling offset 0 must bail out');

  // Negative 3: max_neg > 4096
  const negHuge = assertFrameParity('lane4_neg_max_neg_gt_4096', [
    'uint8_t __hex_stack_frame[8192] = {0};',
    'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '*(uint64 *)((uintptr_t)(sp) - 4112) = a0;',
    'x0 = *(uint64 *)((uintptr_t)(sp) - 4112);',
    'return x0;',
  ]);
  assert.equal(negHuge, null, 'max_neg > 4096 must bail out');

  // Negative 4: dynamic sp mutation
  const negDyn = assertFrameParity('lane4_neg_dynamic_sp', [
    'uint8_t __hex_stack_frame[4096] = {0};',
    'uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    'sp = sp - a0;',
    '*(uint64 *)((uintptr_t)(sp) - 16) = a1;',
    'return *(uint64 *)((uintptr_t)(sp) - 16);',
  ]);
  assert.equal(negDyn, null, 'dynamic sp mutation must bail out');
});

// ---------------------------------------------------------------------------
// Lane 5: Element-typed array indexing for uint64 stack_buf[N]
// ---------------------------------------------------------------------------
test('Lane 5: arm64_ptr_array_pass stack_buf[N] element-typed indexing positive & negative cases', () => {
  const srcPos = [
    'uint64 lane5_pos(uint64 idx, uint64 a)',
    '{',
    '    _Alignas(16) uint64 stack_buf[8];',
    '    uint32_t v0 = *(uint32_t *)(stack_buf + 2);',
    '    uint64 v1 = *(uint64 *)(stack_buf + 3);',
    '    int64_t v2 = *(int64_t *)(stack_buf + 1);',
    '    uint32_t v3 = *(uint32_t *)((uintptr_t)stack_buf + 12);',
    '    uint32_t v4 = *(uint32_t *)((uintptr_t)stack_buf + (idx << 2));',
    '    uint64 v5 = *(uint64 *)((uintptr_t)stack_buf + ((a & 7) << 3));',
    '    uint32_t v6 = *(uint32_t *)((uintptr_t)stack_buf + ((a & 7) << 3));',
    '    uint64 v7 = *(uint64 *)((uintptr_t)stack_buf + ((uint64)(a & 7) << 3));',
    '    uint32_t v8 = *(uint32_t *)((uintptr_t)stack_buf + ((uint64)(a & 7) << 3));',
    '    return (uint64)v0 + v1 + (uint64)v2 + (uint64)v3 + (uint64)v4 + v5 + (uint64)v6 + v7 + (uint64)v8;',
    '}',
  ].join('\n');

  const outPos = rewriteTypedPointersWasm(srcPos, false);
  assert.ok(typeof outPos === 'string', 'expected Lane 5 rewrite to succeed');
  assert.match(outPos, /\(\(uint32_t \*\)stack_buf\)\[4\]/, '*(uint32_t *)(stack_buf + 2) -> ((uint32_t *)stack_buf)[4]');
  assert.match(outPos, /stack_buf\[3\]/, '*(uint64 *)(stack_buf + 3) -> stack_buf[3]');
  assert.match(outPos, /\(\(int64_t \*\)stack_buf\)\[1\]/, 'int64_t must preserve ((int64_t *)stack_buf)[1] cast');
  assert.match(outPos, /\(\(uint32_t \*\)stack_buf\)\[3\]/, '*(uint32_t *)((uintptr_t)stack_buf + 12) -> ((uint32_t *)stack_buf)[3]');
  assert.match(outPos, /\(\(uint32_t \*\)stack_buf\)\[idx\]/, '*(uint32_t *)((uintptr_t)stack_buf + (idx << 2)) -> ((uint32_t *)stack_buf)[idx]');
  // #9993: compound indices lack the width provenance required for
  // rescaling. The original byte address must retain the mask before shift.
  assert.match(outPos, /uint64 v5 = \*\(uint64 \*\)\(\(uintptr_t\)stack_buf \+ \(\(a & 7\) << 3\)\);/);
  assert.match(outPos, /uint32_t v6 = \*\(uint32_t \*\)\(\(uintptr_t\)stack_buf \+ \(\(a & 7\) << 3\)\);/);
  // Explicit wide operands admit both forms, including the residual shift.
  assert.match(outPos, /v7 = stack_buf\[\(uint64\)\(a & 7\)\];/);
  assert.match(outPos, /v8 = \(\(uint32_t \*\)stack_buf\)\[\(\(uint64\)\(a & 7\)\) << 1\];/);
  compiledSnippets.push({
    label: 'lane5_pos',
    code: `#include <stdint.h>\ntypedef uint64_t uint64;\n${outPos}`,
  });

  const srcNeg = [
    'uint64 lane5_neg(uint64 idx)',
    '{',
    '    uint64 stack_buf[8];',
    '    uint32_t n0 = *(uint32_t *)(&stack_buf + 1);',
    '    uint32_t n1 = *(uint32_t *)((uintptr_t)stack_buf + 3);',
    '    uint32_t n2 = *(uint32_t *)((uintptr_t)stack_buf + (uint32_t)(idx << 2));',
    '    return (uint64)n0 + (uint64)n1 + (uint64)n2;',
    '}',
  ].join('\n');
  const outNeg = rewriteTypedPointersWasm(srcNeg, false);
  const checkNeg = outNeg ?? srcNeg;
  assert.match(checkNeg, /\(&stack_buf \+ 1\)/, '&stack_buf + 1 MUST NOT be rewritten to stack_buf[...]');
  assert.match(checkNeg, /\(uintptr_t\)stack_buf \+ 3/, 'unaligned byte offset +3 MUST NOT be rewritten');
  assert.match(checkNeg, /\(uint32_t\)\(idx << 2\)/, '32-bit wrapped shift index MUST NOT be rewritten');
  compiledSnippets.push({
    label: 'lane5_neg',
    code: `#include <stdint.h>\ntypedef uint64_t uint64;\n${checkNeg}`,
  });
});

// ---------------------------------------------------------------------------
// Lane 6: O(N) sound dead pre-call argument store elimination (C++/JS parity)
// ---------------------------------------------------------------------------
test('Lane 6: dead pre-call store elimination positive & negative cases with C++/JS 1:1 parity', () => {
  // Positive: zero-read dead pre-call store & straight-line overwritten store
  const posLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'extern int sink_call(int a, int b);',
    'int lane6_pos(int a)',
    '{',
    '    uint64 t2 = 0;',
    '    uint64 t3 = 0;',
    '    int r = 0;',
    '    t2 = 16;',
    '    t3 = 1;',
    '    r = sink_call(a, 16);',
    '    t3 = (uint64)r;',
    '    return (int)t3;',
    '}',
  ];
  // Both engines can conserve the call without a temporary; JS retains
  // only an exact redundant root int cast. Check every other line and
  // independently execute the call/return data flow below.
  const jsOut = idaStyleLines(posLines, { reexecutable: true, _engine: 'js' });
  resetAllTelemetry();
  const posOut = idaStyleLines(posLines, { reexecutable: true, _engine: 'wasm' });
  assert.deepEqual(Object.keys(getFallbackCounts()).filter(k => k.startsWith('ida_style')), []);
  assert.deepEqual(jsOut.lines.slice(4), ['    return (int)sink_call(a, 16);', '}']);
  assert.deepEqual(posOut, { ...jsOut, lines: [...jsOut.lines.slice(0, 4), '    return sink_call(a, 16);', '}'] });
  const runDir=mkdtempSync(join(tmpdir(),'hex-lane6-call-'));
  try {
    const source=`#include <stdint.h>
#include <limits.h>
static int calls,arg;
int sink_call(int a,int b) { ++calls; arg=b; return a; }
${jsOut.lines.join('\n').replace('lane6_pos','lane6_js')}
${posOut.lines.join('\n')}
int main(void) {
  const int v[]={INT_MIN,-1,0,1,INT_MAX};
  for(unsigned i=0;i<sizeof(v)/sizeof(v[0]);++i) {
    calls=0; if(lane6_js(v[i])!=v[i] || calls!=1 || arg!=16) return 1;
    calls=0; if(lane6_pos(v[i])!=v[i] || calls!=1 || arg!=16) return 2;
  }
  return 0;
}`;
    const cc=['clang','gcc'].find(bin=>spawnSync(bin,['--version'],{timeout:3000}).status===0);
    assert.ok(cc);
    for(const opt of ['-O0','-O2']) {
      const exe=join(runDir,opt.slice(1));
      const built=spawnSync(cc,['-std=c11',opt,'-fsanitize=undefined','-fno-sanitize-recover=undefined','-x','c','-','-o',exe],{input:source,encoding:'utf8'});
      assert.equal(built.status,0,built.stderr);
      const run=spawnSync(exe,[],{encoding:'utf8'});
      assert.equal(run.status,0,run.stderr);
    }
  } finally { rmSync(runDir,{recursive:true,force:true}); }
  compiledSnippets.push({ label: 'lane6_pos_js', code: jsOut.lines.join('\n') });
  const posText = posOut.lines.join('\n');
  assert.doesNotMatch(posText, /\bt2\s*=\s*16\s*;/, 'zero-read pre-call store t2 = 16 must be eliminated');
  assert.doesNotMatch(posText, /\bt3\s*=\s*1\s*;/, 'straight-line overwritten pre-call store t3 = 1 must be eliminated');
  compiledSnippets.push({
    label: 'lane6_pos',
    code: `#include <stdint.h>\n${posText}`,
  });

  // Negative: live in loop, read in intervening stmt, braceless if parent, address-taken &v
  const negLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'extern int sink_call(int a);',
    'extern void take_ptr(uint64 *p);',
    'int lane6_neg(int n, int flag)',
    '{',
    '    uint64 live_loop = 1;',
    '    uint64 read_mid = 0;',
    '    uint64 addr_v = 0;',
    '    uint64 braceless_v = 0;',
    '    int acc = 0;',
    '    for (int i = 0; i < n; i++) {',
    '        acc += (int)live_loop;',
    '        live_loop = 9;',
    '        sink_call(i);',
    '    }',
    '    read_mid = (uint64)n;',
    '    acc += (int)read_mid;',
    '    acc ^= (int)read_mid;',
    '    sink_call(acc);',
    '    addr_v = 7;',
    '    take_ptr(&addr_v);',
    '    if (flag)',
    '        braceless_v = 3;',
    '    sink_call(flag);',
    '    uint64 cf_v = 0;',
    '    cf_v = (uint64)n + 1;',
    '    sink_call(n);',
    '    if (flag) goto L_use;',
    '    cf_v = 2;',
    'L_use:',
    '    return acc + (int)braceless_v + (int)cf_v;',
    '}',
  ];
  const negOut = assertStyleParity('lane6_neg', negLines, { reexecutable: true });
  const negText = negOut.lines.join('\n');
  assert.match(negText, /live_loop\s*=\s*9\s*;/, 'store live across loop back-edge must NOT be eliminated');
  assert.match(negText, /\bread_mid\s*=\s*(?:\(uint64\))?n\s*;/, 'store read before call must NOT be eliminated');
  assert.match(negText, /addr_v\s*=\s*7\s*;/, 'address-taken local store must NOT be eliminated');
  assert.match(negText, /braceless_v\s*=\s*3\s*;/, 'store under braceless if must NOT be eliminated');
  assert.match(negText, /cf_v\s*=\s*\(uint64\)n \+ 1\s*;/, 'store live across single-line if-goto must NOT be eliminated');
  compiledSnippets.push({
    label: 'lane6_neg',
    code: `#include <stdint.h>\n${negText}`,
  });
});

// ---------------------------------------------------------------------------
// Lane 7: Multi-line conditional tail-call epilogue emission
// ---------------------------------------------------------------------------
test('Lane 7: conditional tail-call epilogue preserves the promoted frame slot', () => {
  // #9903: the IR emitter represents the frame directly without raw SP updates.
  const baseAddr = 0x1000n;
  const words = [
    0xD100C3FF, // 0x1000: sub sp, sp, #48
    0xA9027BFD, // 0x1004: stp x29, x30, [sp, #32]
    0xF9000BE0, // 0x1008: str x0, [sp, #16]
    0x910043E0, // 0x100C: add x0, sp, #16
    0x94000040, // 0x1010: bl +0x100 -> 0x1110 (helper_fn)
    0xB40000A0, // 0x1014: cbz x0, +20 -> 0x1028
    0xF9400BE0, // 0x1018: ldr x0, [sp, #16]
    0xA9427BFD, // 0x101C: ldp x29, x30, [sp, #32]
    0x9100C3FF, // 0x1020: add sp, sp, #48
    0xD65F03C0, // 0x1024: ret
    0xD2800020, // 0x1028: mov x0, #1
    0xA9427BFD, // 0x102C: ldp x29, x30, [sp, #32]
    0x9100C3FF, // 0x1030: add sp, sp, #48
    0x14000040, // 0x1034: b +0x100 -> 0x1134 (tail_target)
  ];
  const res = wasmDecompileArm64Function({
    words,
    baseAddr,
    funcName: 'lane7_cond_tail_epilogue',
    symbolFor: (addr) => (addr === 0x1110n ? 'helper_fn' : addr === 0x1134n ? 'tail_target' : null),
  });
  assert.ok(res && typeof res.pseudocode === 'string', 'expected WASM decompile output');
  const rawLines = res.pseudocode.split('\n');
  assert.match(res.pseudocode, /struct stack_frame \{[\s\S]*uint64_t local_20;/);
  assert.match(res.pseudocode, /frame\.local_20 = a1;\s+if \(helper_fn\(&frame\.local_20\) == 0\) \{\n +return tail_target\(1\);\n +\}\s+return frame\.local_20;/);
  assert.doesNotMatch(res.pseudocode, /\b(?:sp|__hex_stack_frame)\b/);
  const styled = assertStyleParity('lane7_cond_tail_epilogue', rawLines, { reexecutable: true });
  const styledText = styled.lines.join('\n');
  assert.doesNotMatch(styledText, /\blocal_buf\b/, 'never disguise stack buffer as local_buf');
  assert.doesNotMatch(styledText, /__hex_stack_frame/, 'multi-line epilogue should allow full frame promotion');

  // State-machine switch (__hex_state) case 0u / case 6u conditional tail-call epilogue promotion (test_heap_memory shape)
  const smLines = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'extern void perror(const char *);',
    'uint64 lane7_sm_heap_shape(uint64 a1)',
    '{',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x0 = a1;',
    '    uint32_t __hex_state = 0u;',
    '    while (1) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            sp = sp - 48;',
    '            *(uint64 *)((uintptr_t)(sp) + 16) = x0;',
    '            __hex_state = 6u;',
    '            break;',
    '        case 6u:',
    '            if (x0 == 0) {',
    '                sp = sp + 48;',
    '                perror("err");',
    '                return 0;',
    '            }',
    '            x0 = *(uint64 *)((uintptr_t)(sp) + 16);',
    '            sp = sp + 48;',
    '            return x0;',
    '        default:',
    '            return 0;',
    '        }',
    '    }',
    '}',
  ];
  // Isolate promotion from the JS-only state-machine reduction.
  const smStyled = assertStyleParity('lane7_sm_heap_shape', smLines, { reexecutable: true, structure: false });
  const smText = smStyled.lines.join('\n');
  assert.doesNotMatch(smText, /__hex_stack_frame/, 'state-machine multi-line conditional tail-call epilogue must promote frame');

  // The full JS pipeline collapses the switch while WASM retains it. Run
  // both outputs against the same return-value and side-effect oracle.
  const dir = mkdtempSync(join(tmpdir(), 'hex-epilogue-'));
  try {
    const exe = join(dir, 'epilogue');
    for (const _engine of ['js', 'wasm']) {
      resetAllTelemetry();
      const { lines } = idaStyleLines(smLines, { reexecutable: true, _engine });
      const source = lines.join('\n');
      assert.doesNotMatch(source, /__hex_stack_frame|\blocal_buf\b/);
      assert.deepEqual(Object.keys(getFallbackCounts()).filter(k => k.startsWith('ida_style')), _engine === 'js' ? ['ida_style_full:wasm_disabled'] : []);
      const test = `
        #include <stdint.h>
        #include <string.h>
        static unsigned calls;
        #define perror report_error
        ${source}
        void report_error(const char *s) { calls += strcmp(s, "err") ? 2 : 1; }
        int main(void) {
          if (lane7_sm_heap_shape(0) != 0 || calls != 1) return 1;
          if (lane7_sm_heap_shape(UINT64_MAX) != UINT64_MAX || calls != 1) return 2;
          return 0;
        }`;
      const build = spawnSync(findCCompiler(), ['-std=c11', '-Werror=int-conversion', '-xc', '-', '-o', exe],
        { input: test, encoding: 'utf8' });
      assert.equal(build.status, 0, build.stderr);
      assert.equal(spawnSync(exe, [], { timeout: 5000 }).status, 0, _engine);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Strict GCC-14 / GCC / Clang C11 compilation verification (0 errors, 0 warnings)
// ---------------------------------------------------------------------------
test('Strict C11 (-Werror=int-conversion -Wall -Wextra) compilation verification of generated snippets', (t) => {
  const cc = findCCompiler();
  if (!cc) {
    t.skip('No C compiler (gcc-14/gcc/clang) available in PATH');
    return;
  }
  assert.ok(compiledSnippets.length >= 5, 'expected generated snippets from Lanes 1-6 to be collected');
  for (const snip of compiledSnippets) {
    compileC11Strict(cc, snip.code, snip.label);
  }
});
