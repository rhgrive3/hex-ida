import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { idaStyleText, liftReexecutableText } from '../js/decompiler/ida-style.js';
import { structureLoops } from '../js/decompiler/ida-structure.js';
import { rewritePointers } from '../js/decompiler/ida-pointers.js';

function assertCompilesC11(code, label = 'snippet') {
  const dir = mkdtempSync(join(tmpdir(), 'hex-c11-reg-'));
  const file = join(dir, 'test.c');
  writeFileSync(file, code, 'utf8');
  try {
    execFileSync('gcc', ['-std=c11', '-fsyntax-only', '-Werror=int-conversion', '-Wno-unused-variable', '-Wno-unused-parameter', file], {
      stdio: 'pipe',
      encoding: 'utf8',
    });
  } catch (err) {
    assert.fail(`GCC C11 syntax check failed for ${label}:\n${err.stderr || err.message}\n--- CODE ---\n${code}`);
  }
}

function liftWithParity(src, label) {
  const jsRes = liftReexecutableText(src, { _engine: 'js' });
  const wasmRes = liftReexecutableText(src, { _engine: 'wasm' });
  assert.equal(wasmRes.code, jsRes.code, `${label}: WASM diverged from JS`);
  return wasmRes;
}

test('c2: dropStackProtector runs in reexecutable mode, re-runs structureLoops, and prunes unused global_XXXX define (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'extern uint64 __stack_chk_guard;',
    'extern void __stack_chk_fail(void);',
    '#define global_14FE8 ((uint64)(uintptr_t)&__stack_chk_guard)',
    'int f(int a)',
    '{',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 x0 = a;',
    '    uint64 x1 = 0, x2 = 0, x3 = 0;',
    '    sp = sp - 32;',
    '    x2 = global_14FE8;',
    '    x3 = *(uint64 *)(uintptr_t)x2;',
    '    *(uint64 *)((uintptr_t)(sp) + 24) = x3;',
    '    if ((int)x0 <= 0) {',
    '        x0 = 1;',
    '        goto LABEL_END;',
    '    }',
    '    x0 = 2;',
    'LABEL_END:',
    '    x1 = global_14FE8;',
    '    x3 = *(uint64 *)((uintptr_t)(sp) + 24);',
    '    x2 = *(uint64 *)(uintptr_t)x1;',
    '    x3 = x3 - x2;',
    '    if (x3 != 0) { __stack_chk_fail(); }',
    '    sp = sp + 32;',
    '    return (int)x0;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c2-dropStackProtector-reexec');
  assert.doesNotMatch(code, /__stack_chk_fail\s*\(\s*\)/, 'canary check should be dropped in reexecutable mode');
  assert.doesNotMatch(code, /#define\s+global_14FE8\b/, 'unused global_14FE8 macro should be pruned');
  assertCompilesC11(code, 'c2-dropStackProtector-reexec');
});

test('c2: straight-line cross-call DCE eliminates dead pure local assigns while preserving &v, side effects, and braceless if (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'extern void sink(int);',
    'extern void take_ptr(uint64 *);',
    'int g_val = 0;',
    'extern uint64 side_fx(int);',
    'int f(int a, int b)',
    '{',
    '    uint64 dead_v = 0;',
    '    uint64 escaped_v = 0;',
    '    uint64 side_v = 0;',
    '    uint64 braceless_v = 0;',
    '    dead_v = 0x1234ULL;',
    '    sink(a);',
    '    dead_v = (uint64)b;',
    '    escaped_v = 7ULL;',
    '    take_ptr(&escaped_v);',
    '    escaped_v = 9ULL;',
    '    side_v = side_fx(b);',
    '    sink(b);',
    '    side_v = 0ULL;',
    '    if ( a > 0 )',
    '        braceless_v = 1ULL;',
    '    sink((int)dead_v);',
    '    return (int)(escaped_v + side_v + braceless_v + (uint64)g_val);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c2-cross-call-dce');
  assert.doesNotMatch(code, /0x1234/, 'dead pure assignment before call + overwrite should be removed');
  assert.match(code, /take_ptr\(&/, 'address-taken local must remain escaped');
  assert.match(code, /side_fx\(b\)/, 'side-effectful call RHS must not be deleted');
  assertCompilesC11(code, 'c2-cross-call-dce');
});

test('c3: cleanupReexecutableCasts strips safe (T *)(uintptr_t) and bytePtr/int64 offset casts, preserves float/double/<64-bit/multi-byte ptr (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stddef.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'int f(uint64 addr, uint8_t *bp, uint32_t *wp, double d, int narrow)',
    '{',
    '    int x = 0;',
    '    uint64 u = (uint64)(uintptr_t)&x;',
    '    void *p1 = (void *)(uintptr_t)addr;',
    '    void *p2 = (void *)(uintptr_t)&x;',
    '    void *p3 = (void *)(uintptr_t)d;',
    '    void *p4 = (void *)(uintptr_t)narrow;',
    '    uint32_t a = *(uint32_t *)((uintptr_t)addr + 4);',
    '    uint32_t b = *(uint32_t *)((uintptr_t)bp + 4);',
    '    uint32_t c = *(uint32_t *)((uintptr_t)wp + 4);',
    '    return (int)(u + (uintptr_t)p1 + (uintptr_t)p2 + (uintptr_t)p3 + (uintptr_t)p4 + a + b + c);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c3-uintptr-safety');
  assert.doesNotMatch(code, /\(uint64\)\s*\(uintptr_t\)/, 'outer (uint64) before (uintptr_t) should be stripped');
  assert.match(code, /\(void\s*\*\)\s*\(uintptr_t\)\s*d\b/, 'double cast must preserve (uintptr_t)');
  assert.match(code, /\(void\s*\*\)\s*\(uintptr_t\)\s*narrow\b/, '32-bit int cast must preserve (uintptr_t)');
  assert.match(code, /\(\(uintptr_t\)\s*wp\s*\+\s*4\)/, 'multi-byte uint32_t * must keep (uintptr_t) before + 4');
  assertCompilesC11(code, 'c3-uintptr-safety');
});

test('c3: bytePtrVars top-level comma split ignores call args in `uint8_t *p = foo(a, wp);` and non-pointer `uint8_t *p, b;` (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'extern uint8_t *foo(int, uint32_t *);',
    'uint32_t f(int a, uint32_t *wp)',
    '{',
    '    uint8_t *p = foo(a, wp);',
    '    uint8_t *q = p, b = 1;',
    '    uint32_t v1 = *(uint32_t *)((uintptr_t)wp + 4);',
    '    uint32_t v2 = *(uint32_t *)((uintptr_t)q + 4);',
    '    return v1 + v2 + b;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c3-byteptr-top-comma');
  assert.match(code, /\(\(uintptr_t\)\s*wp\s*\+\s*4\)/, 'wp from foo(a, wp) must NOT be misclassified as bytePtrVars');
  assertCompilesC11(code, 'c3-byteptr-top-comma');
});

test('c3: ensureStringHeaderForMemset injects <string.h> for memcpy and memmove (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'void copy16(void *dst, const void *src)',
    '{',
    '    memmove(dst, src, 16);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c3-string-h-memmove');
  assert.match(code, /^#include\s*<string\.h>$/m, '<string.h> must be injected for memmove');
  assertCompilesC11(code, 'c3-string-h-memmove');
});

test('c5: __builtin_alloca / VLA pattern with stack-clash-free code compiles cleanly under C11 (JS + WASM parity)', () => {
  const src = [
    '#include <stddef.h>',
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'int vla_sum(int n)',
    '{',
    '    size_t bytes = (size_t)n * sizeof(int);',
    '    int *buf = (int *)__builtin_alloca(bytes);',
    '    int acc = 0;',
    '    for (int i = 0; i < n; ++i) {',
    '        buf[i] = i;',
    '        acc += buf[i];',
    '    }',
    '    return acc;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c5-builtin-alloca');
  assert.match(code, /__builtin_alloca/, '__builtin_alloca must be preserved');
  assertCompilesC11(code, 'c5-builtin-alloca');
});

test('c6: bare backward-goto loop structuring preserves C11 semantics and eliminates gotos (WASM)', () => {
  const recs = [
    { src: 0, indent: 1, code: 'int s = 0;', lits: [], cmt: '', kind: 'decl', blank: false, removed: false },
    { src: 1, indent: 1, code: 'int i = 0;', lits: [], cmt: '', kind: 'decl', blank: false, removed: false },
    { src: 2, indent: 1, code: 'LABEL_1:', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: 3, indent: 1, code: 's += i;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: 4, indent: 1, code: '++i;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: 5, indent: 1, code: 'if (i != 10)', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: 6, indent: 2, code: 'goto LABEL_1;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: 7, indent: 1, code: 'return s;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
  ];
  const out = structureLoops(recs, { _engine: 'wasm' });
  assert.ok(Array.isArray(out), 'WASM structureLoops should structure bare backward-goto loop');
  const joined = out.filter((r) => !r.removed).map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /\bgoto\b/, 'bare backward goto should be eliminated');
  assert.match(joined, /\bdo\s*\{/, 'should become do-while loop');
  assertCompilesC11(`int f(void) {\n${joined}\n}`, 'c6-backward-goto');
});

test('debugRawPtrOff + c3: rewritePointers handles multi-declarator uint64 and *(uint128 *) copy safely (JS + WASM)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'typedef unsigned __int128 uint128;',
    'void copy_blk(void *dst, const void *src)',
    '{',
    '    uint64 a = (uintptr_t)dst, b = (uintptr_t)src;',
    '    *(uint128 *)a = *(uint128 *)b;',
    '}',
  ].join('\n');

  const jsRes = liftReexecutableText(src, { _engine: 'js' });
  const wasmRes = liftReexecutableText(src, { _engine: 'wasm' });
  assertCompilesC11(jsRes.code, 'c3-rewrite-pointers-u128-js');
  assertCompilesC11(wasmRes.code, 'c3-rewrite-pointers-u128-wasm');
  assert.ok(typeof rewritePointers === 'function');
});

test('parity: idaStyleText JS vs WASM 1:1 parity on mixed control flow', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'int mixed(int n)',
    '{',
    '    uint64 x = (uint64)n;',
    '    uint64 t = 0;',
    '    t = x + 1u;',
    '    x = t;',
    '    return (int)x;',
    '}',
  ].join('\n');
  const jsRes = idaStyleText(src, { reexecutable: true, _engine: 'js' });
  const wasmRes = idaStyleText(src, { reexecutable: true, _engine: 'wasm' });
  assert.ok(jsRes && typeof jsRes.code === 'string');
  assert.equal(wasmRes.code, jsRes.code, 'mixed: idaStyleText WASM diverged from JS');
  assertCompilesC11(wasmRes.code, 'parity-mixed-wasm');
});

test('r2/c5: loop-carried pointer induction variable on stack_buf is never mis-folded to stack_buf[0] (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'uint32_t scan_stack_words(uint32_t a, uint32_t b, uint32_t c, uint32_t d, int n)',
    '{',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 sum = 0;',
    '    uint32_t t1 = 0;',
    '    uint32_t acc = 0;',
    '    int cnt = n;',
    '    sp = sp - 32;',
    '    *(uint32_t *)((uintptr_t)(sp) + 0) = a;',
    '    *(uint32_t *)((uintptr_t)(sp) + 4) = b;',
    '    *(uint32_t *)((uintptr_t)(sp) + 8) = c;',
    '    *(uint32_t *)((uintptr_t)(sp) + 12) = d;',
    '    sum = sp;',
    '    while (1) {',
    '        if (cnt <= 0) {',
    '            break;',
    '        }',
    '        t1 = *(uint32_t *)(uintptr_t)sum;',
    '        acc = acc + t1;',
    '        sum += 4;',
    '        cnt = cnt - 1;',
    '    }',
    '    sp = sp + 32;',
    '    return acc;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r2-loop-ptr-induction');
  assert.doesNotMatch(code, /__hex_stack_frame/, 'constant stack frame should promote to stack_buf');
  assert.match(
    code,
    /(?:\+\+[A-Za-z_][A-Za-z0-9_]*\s*;|[A-Za-z_][A-Za-z0-9_]*\+\+\s*;|[A-Za-z_][A-Za-z0-9_]*\s*\+=\s*(?:1|4)\s*;)/,
    'loop pointer induction advance (`++sum` / `sum += 1` / `sum += 4`) must be preserved',
  );
  assert.doesNotMatch(code, /\b(?:acc\s*\+=|t1\s*=)\s*stack_buf\[0\]/, 'loop deref must NOT be erroneously folded to stack_buf[0]');
  assert.doesNotMatch(code, /(?:while|for|do)\b[^{]*\{[^}]*stack_buf\[0\]/, 'loop body must NOT read constant stack_buf[0]');
  assert.match(
    code,
    /(?:\*\(uint32_t \*\)(?:\(uintptr_t\))?[A-Za-z_][A-Za-z0-9_]*|\*(?:sum|v\d+)\b)/,
    'loop deref through stepped pointer must remain intact',
  );
  assertCompilesC11(code, 'r2-loop-ptr-induction');
});

test('r2/c5: general escaped stack pointer with in-frame negative offset promotes to stack_buf without frame[] (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'extern void consume_ptr(void *);',
    'uint32_t neg_off_escape(uint32_t sum)',
    '{',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 acc = 0;',
    '    sp = sp - 32;',
    '    *(uint32_t *)((uintptr_t)(sp) + 0) = 0;',
    '    *(uint32_t *)((uintptr_t)(sp) + 4) = 1;',
    '    acc = sp + 4;',
    '    *(uint32_t *)((uintptr_t)(acc) - 4) = sum;',
    '    consume_ptr((void *)(uintptr_t)acc);',
    '    uint32_t out = *(uint32_t *)((uintptr_t)(sp) + 0);',
    '    sp = sp + 32;',
    '    return out;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r2-inframe-neg-offset');
  assert.doesNotMatch(code, /__hex_stack_frame/, 'in-frame negative offset should promote out of __hex_stack_frame');
  assert.doesNotMatch(code, /\bframe\[/, 'no legacy frame[...] pseudo-stack array should remain');
  assert.match(code, /stack_buf/, 'escaped stack region should promote to stack_buf');
  assertCompilesC11(code, 'r2-inframe-neg-offset');
});

test('r2/c6: large forward `if (cond) goto L; do { ... } while (...); L:` folds into `if (!cond) { ... }` (WASM)', () => {
  const recs = [
    { src: 0, indent: 1, code: 'int acc = 0;', lits: [], cmt: '', kind: 'decl', blank: false, removed: false },
    { src: 1, indent: 1, code: 'int i = 0;', lits: [], cmt: '', kind: 'decl', blank: false, removed: false },
    { src: 2, indent: 1, code: 'if (n <= 0)', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: 3, indent: 2, code: 'goto L_DONE;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: 4, indent: 1, code: 'do {', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
  ];
  let sid = 5;
  for (let k = 0; k < 28; k++) {
    recs.push({ src: sid++, indent: 2, code: `acc += i + ${k};`, lits: [], cmt: '', kind: 'stmt', blank: false, removed: false });
  }
  recs.push(
    { src: sid++, indent: 2, code: 'if (acc > 1000) {', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: sid++, indent: 3, code: 'acc -= 100;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: sid++, indent: 2, code: '}', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: sid++, indent: 2, code: '++i;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: sid++, indent: 1, code: '} while (i < n);', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: sid++, indent: 1, code: 'L_DONE:', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
    { src: sid++, indent: 1, code: 'return acc;', lits: [], cmt: '', kind: 'stmt', blank: false, removed: false },
  );

  const out = structureLoops(recs, { _engine: 'wasm' });
  assert.ok(Array.isArray(out), 'WASM structureLoops should fold large forward if-goto over do-while');
  const joined = out.filter((r) => !r.removed).map((r) => r.code).join('\n');
  assert.doesNotMatch(joined, /\bgoto\s+L_DONE\b/, 'forward goto L_DONE should be eliminated');
  assert.doesNotMatch(joined, /\bL_DONE:/, 'single-ref label L_DONE: should be eliminated');
  assert.match(joined, /\bif\s*\([^)]*\)\s*\{/, 'should fold into structured if (!cond) { ... }');
  assertCompilesC11(`int f(int n) {\n${joined}\n}`, 'r2-large-forward-if-goto-do-while');
});

test('r2/c2+c3: dead memcpy return assign removal and single-use uint128 temp-copy folding (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stddef.h>',
    '#include <string.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'typedef unsigned __int128 uint128;',
    'int copy_helpers(void *dst, const void *src, size_t n)',
    '{',
    '    uint64 dead_ret = 0;',
    '    uint128 tmp128 = 0;',
    '    dead_ret = (uintptr_t)memcpy(dst, src, n);',
    '    tmp128 = *(uint128 *)src;',
    '    *(uint128 *)dst = tmp128;',
    '    return 0;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r2-dead-memcpy-and-u128-fold');
  assert.match(code, /\bmemcpy\s*\(/, 'memcpy side-effecting call must be preserved');
  assert.doesNotMatch(code, /=\s*\(uintptr_t\)\s*memcpy\s*\(/, 'dead `(uintptr_t)memcpy(...)` LHS assignment should be stripped');
  assert.doesNotMatch(code, /\btmp128\b/, 'single-use uint128 temp variable should be folded away');
  assertCompilesC11(code, 'r2-dead-memcpy-and-u128-fold');
});

test('r2/c3: strips redundant (uint32_t)/(void *)/(int32_t) casts while preserving float/double, const T *, and variadic printf (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stddef.h>',
    '#include <stdlib.h>',
    '#include <stdio.h>',
    '#include <string.h>',
    'extern void take_mut(void *);',
    'int cast_cleanup_guards(uint32_t a, uint32_t b, int si, double d, float fl, uint32_t *buf, const uint32_t *cptr)',
    '{',
    '    uint32_t u = 0;',
    '    uint32_t uf = 0;',
    '    int s_out = 0;',
    '    u = (uint32_t)(a + b);',
    '    uf = (uint32_t)(d + (double)fl);',
    '    s_out = (int32_t)si + 1;',
    '    memset((void *)buf, 0, 16);',
    '    take_mut((void *)cptr);',
    '    printf("%p\\n", (void *)buf);',
    '    free((void *)buf);',
    '    return (int)(u + uf) + s_out;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r2-cast-cleanup-guards');
  assert.doesNotMatch(code, /\bu\s*=\s*\(uint32_t\)\s*\(\s*a\s*\+\s*b\s*\)/, 'redundant outer (uint32_t) on uint32_t LHS should be stripped');
  assert.doesNotMatch(code, /\bmemset\s*\(\s*\(void\s*\*\)\s*buf\b/, 'redundant (void *) on non-const pointer arg to memset should be stripped');
  assert.doesNotMatch(code, /\bfree\s*\(\s*\(void\s*\*\)\s*buf\b/, 'redundant (void *) on non-const pointer arg to free should be stripped');
  assert.doesNotMatch(code, /\(int32_t\)\s*si\b/, 'redundant (int32_t) on declared int var should be stripped');
  assert.match(code, /\btake_mut\s*\(\s*\(void\s*\*\)\s*cptr\b/, 'const T * must keep (void *) cast to avoid -Wdiscarded-qualifiers');
  assert.match(code, /\bprintf\s*\([^;]*\(void\s*\*\)\s*buf\b/, 'variadic printf must preserve (void *) cast');
  assertCompilesC11(code, 'r2-cast-cleanup-guards');
});
