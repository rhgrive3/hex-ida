import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requireCCompilers } from '../tools/ci/c-compilers.mjs';

import { idaStyleText, liftReexecutableText } from '../js/decompiler/ida-style.js';
import { lowerArm64RawAssembly } from '../js/decompiler/arm64-extra-semantics.js';
import { structureLoops } from '../js/decompiler/ida-structure.js';
import { rewritePointers } from '../js/decompiler/ida-pointers.js';
import { postprocessWasmGeneralC, wasmDecompileArm64Function } from '../js/core/hex-engine-bridge.js';
import { isStandaloneGlobalPreludeDeclaration } from '../js/decompiler/c-output-closure.js';

function assertCompilesC11(code, label = 'snippet') {
  const dir = mkdtempSync(join(tmpdir(), 'hex-c11-reg-'));
  const file = join(dir, 'test.c');
  writeFileSync(file, code, 'utf8');
  try {
    for (const compiler of requireCCompilers()) {
      execFileSync(compiler, ['-std=c11', '-fsyntax-only', '-Werror=int-conversion', '-Wno-unused-variable', '-Wno-unused-parameter', file], {
        stdio: 'pipe',
        encoding: 'utf8',
      });
    }
  } catch (err) {
    assert.fail(`C11 syntax check failed for ${label}:\n${err.stderr || err.message}\n--- CODE ---\n${code}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertRunsC11(code, label) {
  const dir=mkdtempSync(join(tmpdir(),'hex-c11-exec-'));
  try {
    const file=join(dir,'case.c'),exe=join(dir,'case');
    writeFileSync(file,code,'utf8');
    for(const opt of ['-O0','-O2']) {
      execFileSync('gcc',['-std=c11',opt,'-fsanitize=undefined','-fno-sanitize-recover=undefined',file,'-o',exe],{stdio:'pipe'});
      assert.match(execFileSync(exe,[],{encoding:'utf8',stdio:'pipe'}),/ok\s*$/,label+opt);
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

function liftWithParity(src, label, options = {}, projectJs = code => code) {
  const jsRes = liftReexecutableText(src, { ...options, _engine: 'js' });
  const wasmRes = liftReexecutableText(src, { ...options, _engine: 'wasm' });
  const expected = projectJs(jsRes.code);
  if (expected !== jsRes.code) assertCompilesC11(jsRes.code, label + '-js');
  assert.equal(wasmRes.code, expected, `${label}: WASM diverged from JS`);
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
    '    uint8_t c_unaligned = *(uint8_t *)((uintptr_t)wp + 5);',
    '    return (int)(u + (uintptr_t)p1 + (uintptr_t)p2 + (uintptr_t)p3 + (uintptr_t)p4 + a + b + c + c_unaligned);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c3-uintptr-safety');
  assert.doesNotMatch(code, /\(uint64\)\s*\(uintptr_t\)/, 'outer (uint64) before (uintptr_t) should be stripped');
  assert.match(code, /\(void\s*\*\)\s*\(uintptr_t\)\s*d\b/, 'double cast must preserve (uintptr_t)');
  assert.match(code, /\(void\s*\*\)\s*\(uintptr_t\)\s*narrow\b/, '32-bit int cast must preserve (uintptr_t)');
  assert.match(code, /\(\(uintptr_t\)\s*wp\s*\+\s*5\)/, 'unaligned byte offset on multi-byte uint32_t * must keep (uintptr_t) before + 5');
  assert.match(code, /\bwp\[1\]/, 'aligned *(uint32_t *)((uintptr_t)wp + 4) should fold cleanly to wp[1]');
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
    '    uint8_t v1_unaligned = *(uint8_t *)((uintptr_t)wp + 5);',
    '    uint32_t v2 = *(uint32_t *)((uintptr_t)q + 4);',
    '    return v1 + v1_unaligned + v2 + b;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'c3-byteptr-top-comma');
  assert.match(code, /\(\(uintptr_t\)\s*wp\s*\+\s*5\)/, 'wp from foo(a, wp) must NOT be misclassified as bytePtrVars');
  assert.match(code, /\bwp\[1\]/, 'aligned *(uint32_t *)((uintptr_t)wp + 4) should fold cleanly to wp[1]');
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

  // Both engines now prove the load's exact uint32_t type. Compare all
  // lines directly (no engine-specific temporary normalization).
  const { code } = liftWithParity(src, 'r2-loop-ptr-induction', {}, js => {
    assert.match(js, /acc \+= \*sum;\n        \+\+sum;/);
    return js;
  });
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
  assertRunsC11(code+`\n#include <stdio.h>
int main(void) {
  const uint32_t a[4]={UINT32_MAX,2,3,4};
  uint32_t sum=0;
  for(int n=0;n<=8;++n) {
    if(n>0 && n<=4) sum+=a[n-1];
    if(scan_stack_words(a[0],a[1],a[2],a[3],n)!=sum) return 1;
  }
  puts("ok"); return 0;
}`, 'r2-loop-ptr-induction');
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

  let jsCode;
  const { code } = liftWithParity(src, 'r2-dead-memcpy-and-u128-fold', {}, js => {
    jsCode=js;
    // The core may preserve a staged 16-byte load/store in JS, whereas
    // WASM's dedicated bulk-copy pass recognizes exactly this pair. Check
    // the destination, source, width, order and every other output line.
    assert.match(js,/uint128 tmp128;\n\n    memcpy\(dst, src, n\);\n    tmp128 = \*\(uint128 \*\)src;\n    \*\(uint128 \*\)dst = tmp128;/);
    return js.replace('    uint128 tmp128;\n\n','')
      .replace('    tmp128 = *(uint128 *)src;\n    *(uint128 *)dst = tmp128;','    memmove(dst, src, 16);');
  });
  assert.match(code, /\bmemcpy\s*\(/, 'memcpy side-effecting call must be preserved');
  assert.doesNotMatch(code, /=\s*\(uintptr_t\)\s*memcpy\s*\(/, 'dead `(uintptr_t)memcpy(...)` LHS assignment should be stripped');
  assert.doesNotMatch(code, /\btmp128\b/, 'single-use uint128 temp variable should be folded away');
  assertCompilesC11(code, 'r2-dead-memcpy-and-u128-fold');
  assertRunsC11(src.replace('copy_helpers','raw_copy')+'\n'+jsCode.replace('copy_helpers','js_copy')+'\n'+code+`
#include <stdio.h>
int main(void) {
  uint128 input[3],orig[3],host[3],wasm[3];
  unsigned char *src=(unsigned char *)input;
  for(unsigned i=0;i<48;++i) src[i]=(unsigned char)(i*17+3);
  for(size_t n=0;n<=48;++n) {
    memset(orig,0xee,48); memset(host,0xee,48); memset(wasm,0xee,48);
    if(raw_copy(orig,input,n)||js_copy(host,input,n)||copy_helpers(wasm,input,n)) return 1;
    if(memcmp(orig,host,48)||memcmp(orig,wasm,48)) return 2;
    for(size_t i=0;i<48;++i) {
      unsigned char want=i<(n>16?n:16)?src[i]:0xee;
      if(((unsigned char *)wasm)[i]!=want) return 3;
    }
  }
  if(raw_copy(input,input,0)||js_copy(input,input,0)||copy_helpers(input,input,0)) return 4;
  for(unsigned i=0;i<48;++i) if(src[i]!=(unsigned char)(i*17+3)) return 5;
  puts("ok"); return 0;
}`, 'r2-dead-memcpy-and-u128-fold');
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

  const { code } = liftWithParity(src, 'r2-cast-cleanup-guards', {}, js => {
    // si+1 is evaluated before other live calls. Do not require a move
    // across those records: retain staging and exact engine parity.
    assert.match(js, /int s_out = si \+ 1;/);
    return js;
  });
  assert.doesNotMatch(code, /\bu\s*=\s*\(uint32_t\)\s*\(\s*a\s*\+\s*b\s*\)/, 'redundant outer (uint32_t) on uint32_t LHS should be stripped');
  assert.doesNotMatch(code, /\bmemset\s*\(\s*\(void\s*\*\)\s*buf\b/, 'redundant (void *) on non-const pointer arg to memset should be stripped');
  assert.doesNotMatch(code, /\bfree\s*\(\s*\(void\s*\*\)\s*buf\b/, 'redundant (void *) on non-const pointer arg to free should be stripped');
  assert.doesNotMatch(code, /\(int32_t\)\s*si\b/, 'redundant (int32_t) on declared int var should be stripped');
  assert.match(code, /\btake_mut\s*\(\s*\(void\s*\*\)\s*cptr\b/, 'const T * must keep (void *) cast to avoid -Wdiscarded-qualifiers');
  assert.match(code, /\bprintf\s*\([^;]*\(void\s*\*\)\s*buf\b/, 'variadic printf must preserve (void *) cast');
  assertCompilesC11(code, 'r2-cast-cleanup-guards');
  assertRunsC11(code+`
static const uint32_t target=123;
static int observed;
void take_mut(void *p) { observed = p == (const void *)&target; }
int main(void) {
  for(int si=-3;si<=4;si++) {
    uint32_t *buf=malloc(16);
    if(!buf) return 1;
    if(cast_cleanup_guards(7,9,si,6.5,1.5f,buf,&target)!=25+si || !observed) return 2;
  }
  puts("ok"); return 0;
}`, 'r2-cast-cleanup-guards');
});

test('r3/c3: prunes unused NEON static inline helpers and simplifies used NEON helpers to 0-cast C11', () => {
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT64_TYPE__ uint64_t;',
    'typedef __INT64_TYPE__ int64_t;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef unsigned __int128 uint128;',
    '#ifndef __HEX_UNUSED',
    '#if defined(__GNUC__) || defined(__clang__)',
    '#define __HEX_UNUSED __attribute__((unused))',
    '#else',
    '#define __HEX_UNUSED',
    '#endif',
    '#endif',
    'static inline __HEX_UNUSED uint128 __hex_vadd(uint128 a, uint128 b, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(a >> s) + (uint64_t)(b >> s)) & m)) << s; } return r; }',
    'static inline __HEX_UNUSED uint128 __hex_vsub(uint128 a, uint128 b, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; r |= (uint128)((((uint64_t)(a >> s) - (uint64_t)(b >> s)) & m)) << s; } return r; }',
    'static inline __HEX_UNUSED uint128 __hex_vdup(uint64_t el, int n, int w) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; uint64_t v = el & m; for (int k = 0; k < n; ++k) r |= (uint128)v << (k * w); return r; }',
    'static inline __HEX_UNUSED uint128 __hex_vcmp(uint128 a, uint128 b, int n, int w, int mode) { uint128 r = 0; uint64_t m = w == 64 ? ~0ULL : (1ULL << w) - 1ULL; for (int k = 0; k < n; ++k) { int s = k * w; uint64_t ua = (uint64_t)(a >> s) & m, ub = (uint64_t)(b >> s) & m; int64_t sa = w == 64 ? (int64_t)ua : ((int64_t)(ua << (64 - w)) >> (64 - w)), sb = w == 64 ? (int64_t)ub : ((int64_t)(ub << (64 - w)) >> (64 - w)); int hit = mode == 0 ? (ua == ub) : mode == 1 ? (sa > sb) : mode == 2 ? (sa >= sb) : mode == 3 ? (ua > ub) : mode == 4 ? (ua >= ub) : mode == 5 ? ((ua & ub) != 0) : mode == 6 ? (sa < 0) : (sa <= 0); if (hit) r |= (uint128)m << s; } return r; }',
    'uint64 neon_sum(uint64 a1, uint64 a2)',
    '{',
    '    uint128 v0 = __hex_vdup(a1, 4, 32);',
    '    uint128 v1 = __hex_vdup(a2, 4, 32);',
    '    uint128 v2 = __hex_vadd(v0, v1, 4, 32);',
    '    uint128 v3 = __hex_vcmp(v2, v0, 4, 32, 1);',
    '    return (uint64)(v2 ^ v3);',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(raw);
  assert.doesNotMatch(res.text, /__hex_vsub/, 'unused __hex_vsub helper must be pruned');
  assert.match(res.text, /static inline __HEX_UNUSED uint128 __hex_vadd\(/, 'used __hex_vadd helper must remain');
  assert.match(res.text, /static inline __HEX_UNUSED uint128 __hex_vdup\(/, 'used __hex_vdup helper must remain');
  assert.match(res.text, /static inline __HEX_UNUSED uint128 __hex_vcmp\(/, 'used __hex_vcmp helper must remain');
  const helperLines = res.text.split('\n').filter((l) => l.startsWith('static inline '));
  assert.equal(helperLines.length, 3, 'exactly 3 used NEON helpers should remain');
  for (const hl of helperLines) {
    assert.doesNotMatch(hl, /\((?:uint128|uint64_t|int64_t|uint32_t|int32_t)\)/, `helper line should have 0 redundant casts: ${hl}`);
  }
  assertCompilesC11(res.text, 'r3-neon-helper-prune-and-clean');
});

test('r3/c3: promotes uniform-access static global buffers to typed arrays while guarding mixed-width and escaped globals', () => {
  const roBuf = new Uint8Array(16);
  const dv = new DataView(roBuf.buffer);
  dv.setUint32(0, 0x11223344, true);
  dv.setUint32(4, 0x55667788, true);
  dv.setUint32(8, 0x99aabbcc, true);
  dv.setUint32(12, 0xddeeff00, true);
  const sections = [
    { name: '.rodata', address: 0x4000n, size: 16n, offset: 0, writable: false },
  ];
  const rawUniform = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_4000_buf[512] = {0};',
    '#define global_4000 (__hex_global_4000_buf[0])',
    'uint32_t sum_ro_u32(uint64 idx)',
    '{',
    '    uint32_t a = *(uint32_t *)&global_4000;',
    '    uint32_t b = *(uint32_t *)(&global_4000 + 4);',
    '    uint32_t c = *(uint32_t *)(&global_4000 + 4 * idx);',
    '    return a + b + c;',
    '}',
  ].join('\n');

  const resUniform = postprocessWasmGeneralC(rawUniform, { fileBytes: roBuf, sections });
  assert.match(resUniform.text, /static _Alignas\(16\) uint32_t __hex_global_4000_buf\[4\] = \{ 0x11223344U, 0x55667788U, 0x99aabbccU, 0xddeeff00U \};/);
  assert.match(resUniform.text, /^#define global_4000 __hex_global_4000_buf$/m);
  assert.match(resUniform.text, /global_4000\[0\]/);
  assert.match(resUniform.text, /global_4000\[1\]/);
  assert.match(resUniform.text, /global_4000\[idx\]/);
  assert.doesNotMatch(resUniform.text, /\*\(uint32_t \*\)/);
  assert.equal(isStandaloneGlobalPreludeDeclaration('#define global_4000 __hex_global_4000_buf'), true);
  assert.equal(isStandaloneGlobalPreludeDeclaration('static _Alignas(16) uint32_t __hex_global_4000_buf[4] = { 0x11223344U, 0x55667788U, 0x99aabbccU, 0xddeeff00U };'), true);
  assertCompilesC11(resUniform.text, 'r3-uniform-typed-global-u32');

  // Guard: mixed-width access or bare &global_4000 escape must remain uint8_t buffer
  const rawMixed = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_4000_buf[512] = {0};',
    '#define global_4000 (__hex_global_4000_buf[0])',
    'uint32_t mixed_ro(void)',
    '{',
    '    uint32_t a = *(uint32_t *)&global_4000;',
    '    uint8_t b = *(uint8_t *)(&global_4000 + 4);',
    '    return a + b;',
    '}',
  ].join('\n');
  const resMixed = postprocessWasmGeneralC(rawMixed, { fileBytes: roBuf, sections });
  assert.match(resMixed.text, /static _Alignas\(16\) uint8_t __hex_global_4000_buf\[16\]/);
  assertCompilesC11(resMixed.text, 'r3-mixed-width-global-stays-u8');
});

test('r3/c3+c6: mixed cast/uncast switch dispatch and case-goto-return structuring (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'int dispatch_mixed(uint64 t3)',
    '{',
    '    int ret = 0;',
    '    if (t3 == 6) goto L_CASE6;',
    '    if ((uint32_t)t3 == 5) goto L_CASE5;',
    '    if ((uint32_t)t3 == 4) goto L_CASE4;',
    '    if (t3 == 3) goto L_CASE3;',
    '    return -1;',
    'L_CASE6:',
    '    ret = 60;',
    '    goto L_RET;',
    'L_CASE5:',
    '    ret = 50;',
    '    goto L_RET;',
    'L_CASE4:',
    '    ret = 40;',
    '    goto L_RET;',
    'L_CASE3:',
    '    ret = 30;',
    'L_RET:',
    '    return ret;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r3-mixed-switch-and-return-inline');
  assert.match(code, /return\s+(?:60|50|40|30|ret)\s*;/, 'case return values should be preserved');
  assertCompilesC11(code, 'r3-mixed-switch-and-return-inline');
});

test('r3/c3+c5: aligned stack_buf typed offset and negative pointer subscript t1[-1] (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'uint32_t indexed_access(uint32_t *t1, uint32_t v)',
    '{',
    '    uint8_t stack_buf[16] = {0};',
    '    *(uint32_t *)(stack_buf + 4) = v;',
    '    uint32_t prev = *(uint32_t *)((uintptr_t)t1 - 4);',
    '    return *(uint32_t *)(stack_buf + 4) + prev;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r3-aligned-stack-and-neg-subscript');
  assert.doesNotMatch(code, /\(uintptr_t\)t1\s*-\s*4/, 'negative byte offset on uint32_t * should fold cleanly');
  assertCompilesC11(code, 'r3-aligned-stack-and-neg-subscript');
});

test('r3/c5: live-range separation and escape-only promotion keep non-escaped scalars clean (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'extern void consume_ptr(void *p);',
    'uint64 split_and_escape(uint64 a1, uint64 a2)',
    '{',
    '    uint8_t __hex_stack_frame[128] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint64 t1 = a1 + 1;',
    '    *(uint64 *)(sp - 16) = t1;',
    '    consume_ptr((void *)(sp - 16));',
    '    t1 = a2 * 3;',
    '    return t1 + *(uint64 *)(sp - 16);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r3-live-range-and-escape-only');
  assert.match(code, /consume_ptr\s*\(/, 'escape call must be preserved');
  assertCompilesC11(code, 'r3-live-range-and-escape-only');
});

test('r5/c3: perror((const char *)(uintptr_t)(s)) with const char *s simplifies to perror(s) without ReferenceError (JS + WASM parity)', () => {
  const src = [
    '#include <stdio.h>',
    '#include <stdint.h>',
    'void log_err(const char *s)',
    '{',
    '    perror((const char *)(uintptr_t)(s));',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r5-perror-const-char-uintptr');
  assert.match(code, /\bperror\s*\(\s*s\s*\)\s*;/, 'perror should simplify to perror(s)');
  assert.doesNotMatch(code, /\(uintptr_t\)/, 'redundant (const char *)(uintptr_t) cast should be stripped');
  assertCompilesC11(code, 'r5-perror-const-char-uintptr');
});

test('r5/c3: ((uint128 *)stack_buf)[1] = *(uint128 *)((uintptr_t)&global_13D98 + 16) preserves (uint8_t *)&global_13D98 + 16 stride in memcpy (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <string.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'typedef unsigned __int128 uint128;',
    'static _Alignas(16) uint64 __hex_global_13D98_buf[8] = {0};',
    '#define global_13D98 (__hex_global_13D98_buf[0])',
    'void copy_global_off(void)',
    '{',
    '    uint8_t stack_buf[32] = {0};',
    '    ((uint128 *)stack_buf)[1] = *(uint128 *)((uintptr_t)&global_13D98 + 16);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r5-global-memcpy-u8-stride');
  assert.match(
    code,
    /\bmemcpy\s*\(\s*&stack_buf\[16\]\s*,\s*\(uint8_t\s*\*\)\s*&global_13D98\s*\+\s*16\s*,\s*16\s*\)\s*;/,
    'memcpy source must preserve (uint8_t *)&global_13D98 + 16 byte stride',
  );
  assertCompilesC11(code, 'r5-global-memcpy-u8-stride');
});

test('r5/c3+c5: uint64 t4 = 0; t4 = __builtin_alloca(t5); restores (uintptr_t)__builtin_alloca(t5) for C11 (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'uint64 alloc_u64(uint64 t5)',
    '{',
    '    uint64 t4 = 0;',
    '    t4 = __builtin_alloca(t5);',
    '    if (t5 > 8) {',
    '        t4 = t4 + 4;',
    '    }',
    '    return t4;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r5-alloca-u64-uintptr-restore');
  assert.match(
    code,
    /\bt4\s*=\s*\(uintptr_t\)\s*__builtin_alloca\s*\(\s*t5\s*\)\s*;/,
    'assigning __builtin_alloca to uint64 scalar must restore (uintptr_t) cast',
  );
  assertCompilesC11(code, 'r5-alloca-u64-uintptr-restore');
});

test('r12/c3: stack_buf[N] typed access repromotes *(T *)stack_buf and *(T *)(stack_buf + idx) (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'uint32_t read_sb(uint32_t idx)',
    '{',
    '    _Alignas(16) uint8_t stack_buf[64] = {0};',
    '    *(uint32_t *)stack_buf = 7;',
    '    if (idx < 15) {',
    '        *(uint32_t *)(stack_buf + idx * 4) = idx;',
    '    }',
    '    return *(uint32_t *)stack_buf + *(uint32_t *)(stack_buf + 4);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r12-stack-buf-typed-access');
  assert.doesNotMatch(code, /\*\(uint32_t \*\)stack_buf\b/, 'direct *(uint32_t *)stack_buf cast should be repromoted');
  assert.match(code, /\bstack_buf_u32\[0\]\s*=\s*7\b/, 'should repromote to typed stack_buf_u32[0]');
  assert.match(code, /\bstack_buf_u32\[0\]\s*\+\s*stack_buf_u32\[1\]/, 'should repromote both Form 2 and Form 1');
  assertCompilesC11(code, 'r12-stack-buf-typed-access');
});

test('r12/c3: multi-decl __cin = (uint64_t)(a < b) strips redundant (uint64_t) and dead (uintptr_t)&global store (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef __UINT64_TYPE__ uint64;',
    'static uint64 global_1000 = 0;',
    'uint64 cmp_and_dead(uint64 a, uint64 b)',
    '{',
    '    uint64 dead_g = 0;',
    '    dead_g = (uintptr_t)&global_1000;',
    '    uint64 r = 0;',
    '    { uint64 __ca = a, __cin = (uint64)(a < b); r = __ca + __cin; }',
    '    return r;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r12-cin-u64-and-dead-uptr-global');
  assert.doesNotMatch(code, /__cin\s*=\s*\(uint64(?:_t)?\)/, 'redundant (uint64_t) on comparison in __cin multi-decl should be stripped');
  assert.doesNotMatch(code, /\bdead_g\b/, 'dead (uintptr_t)&global_1000 store should be eliminated');
  assertCompilesC11(code, 'r12-cin-u64-and-dead-uptr-global');
});

test('r12/c3: (void *)((uintptr_t)&g) strips (uintptr_t) and preserves arithmetic postfix (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'extern void take_ptr(void *p);',
    'static uint64_t global_2000 = 0;',
    'void call_with_global(void)',
    '{',
    '    take_ptr((void *)((uintptr_t)&global_2000));',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r12-void-uptr-global');
  assert.doesNotMatch(code, /\(uintptr_t\)/, 'redundant (uintptr_t) in (void *)((uintptr_t)&global_2000) should be stripped');
  assertCompilesC11(code, 'r12-void-uptr-global');
});

test('r13/c3: post-tidy pointer re-promotion cleans casts after forward substitution (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'uint64 post_ptr_sum(uint64 a0, uint64 a1)',
    '{',
    '    uint64 t0 = a0;',
    '    uint64 v0 = *(uint32_t *)((uintptr_t)(t0) + (a1 << 2));',
    '    return v0;',
    '}',
  ].join('\n');

  // Explicit engine selection disables automatic pointer indexing.
  const { code } = liftWithParity(src, 'r13-post-ptr-repromote', { ptrArrayPass: true });
  assert.match(code, /uint32_t v1 = t0\[a1\];/);
  assert.doesNotMatch(code, /\(uintptr_t\)/, 'post-tidy pointer re-promotion should eliminate (uintptr_t)');
  assertCompilesC11(code, 'r13-post-ptr-repromote');
});

test('r13/c3: strict fn-ptr (uintptr_t) elision strips safe &sub_XXXX and 0/NULL (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern int sub_1000(int x);',
    'extern void take_cb(int (*cb)(int), void (*cb2)(void));',
    'void fnptr_cast_elide(void)',
    '{',
    '    take_cb((int (*)(int))(uintptr_t)&sub_1000, (void (*)(void))(uintptr_t)0);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r13-fnptr-uptr');
  assert.doesNotMatch(code, /\(uintptr_t\)/, 'safe fn-ptr (uintptr_t)&sub_1000 and (uintptr_t)0 should be stripped');
  assertCompilesC11(code, 'r13-fnptr-uptr');
});

test('r13/c3: Step 2.6 decl-init dead (uintptr_t)&global_XXXX and for-init overwrite (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'static uint64 global_3000 = 0;',
    'uint64 step26_decl_and_for(uint64 n)',
    '{',
    '    uint64 x8 = (uintptr_t)&global_3000;',
    '    int sum = 0;',
    '    for (x8 = 0; x8 < n; x8 = x8 + 1) {',
    '        sum = sum + x8;',
    '    }',
    '    return sum;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r13-step26-decl-for');
  assert.doesNotMatch(code, /\(uintptr_t\)&global_3000/, 'dead decl-init (uintptr_t)&global_3000 overwritten by for-init should be stripped');
  assertCompilesC11(code, 'r13-step26-decl-for');
});

test('r13/c3: (void *) return cast and same-signedness 32-bit cast elision with safety guards (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'void *ret_void_ptr(uint32_t *p)',
    '{',
    '    return (void *)p;',
    '}',
    'uint32_t same_sign_u32(uint32_t a, uint32_t b, int32_t c)',
    '{',
    '    uint32_t x = (uint32_t)(a + b);',
    '    int32_t y = (int32_t)c;',
    '    return (uint32_t)x + (uint32_t)(y + 1);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r13-void-ret-u32-i32');
  assert.doesNotMatch(code, /return\s+\(\s*void\s*\*\s*\)\s*p/, 'redundant (void *) on return of uint32_t * should be stripped');
  assert.doesNotMatch(code, /\(int32_t\)\s*c\b/, 'redundant (int32_t) on int32_t c should be stripped');
  assertCompilesC11(code, 'r13-void-ret-u32-i32');
});

test('r13/c3: memcmp/free/memset (void *) elision and negative safety guards (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    'int libc_void_ptr_guards(uint32_t *buf, const char *cs, uint64_t u64_val, uint32_t u32_val)',
    '{',
    '    int cmp = memcmp((void *)cs, (void *)buf, 4);',
    '    memset((void *)buf, 0, 4);',
    '    free((void *)buf);',
    '    return cmp + ((int32_t)u32_val < 0 ? 1 : 0) + (int)(u64_val & 1);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r13-libc-void-neg-guards');
  assert.doesNotMatch(code, /memcmp\s*\(\s*\(\s*void\s*\*\s*\)/, 'const char * in memcmp((void *)cs, ...) should strip (void *)');
  assert.doesNotMatch(code, /memset\s*\(\s*\(\s*void\s*\*\s*\)/, 'uint32_t * in memset((void *)buf, ...) should strip (void *)');
  assert.doesNotMatch(code, /free\s*\(\s*\(\s*void\s*\*\s*\)/, 'uint32_t * in free((void *)buf) should strip (void *)');
  assert.match(code, /\(int32_t\)\s*u32_val/, 'cross-signedness (int32_t)u32_val must be preserved');
  assertCompilesC11(code, 'r13-libc-void-neg-guards');
});

test('r14/c3: Pass C strips redundant (size_t) on exact size_t args with float/non-pure guards (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    '#include <stdio.h>',
    'void *r14_pass_c(void *dst, const void *src, char *buf, uint32_t n, uint32_t len, uint32_t cap, double d)',
    '{',
    '    void *p = malloc((size_t)(n + 1));',
    '    void *q = malloc((size_t)(n + d));',
    '    memcpy(dst, src, (size_t)len);',
    '    snprintf(buf, (size_t)cap, "%s", "ok");',
    '    return p ? p : q;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r14-pass-c');
  assert.doesNotMatch(code, /malloc\s*\(\s*\(size_t\)\s*\(\s*n\s*\+\s*1/, 'outermost (size_t)(n + 1) in malloc should be stripped');
  assert.doesNotMatch(code, /memcpy\s*\([^;]*,\s*\(size_t\)\s*len\s*\)/, '(size_t)len in memcpy should be stripped');
  assert.match(code, /malloc\s*\(\s*\(size_t\)\s*\(\s*n\s*\+\s*d\s*\)\s*\)/, '(size_t)(n + d) with double must be preserved');
  assert.match(code, /snprintf\s*\(\s*buf\s*,\s*cap\s*,/, '(size_t)cap in snprintf arg 1 should be stripped');
  assertCompilesC11(code, 'r14-pass-c');
});

test('r14/c3: Pass D strips (uint32_t) on ring-safe 32-bit stores and preserves upper-bit-sensitive ops (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern void sink_u64(uint64);',
    'uint32_t r14_pass_d(uint32_t c, uint64 x64, uint64 y64, uint64 u64_arg, void *p0, void *p1)',
    '{',
    '    uint64 v = u64_arg + 1;',
    '    uint64 w = u64_arg + 2;',
    '    if (c == 1) {',
    '        v = (uint32_t)(x64 + y64);',
    '        *(uint32_t *)p0 = (uint32_t)v;',
    '        *(uint32_t *)p1 = (uint32_t)v;',
    '        v = (uint32_t)(v + 1);',
    '        *(uint32_t *)p0 = (uint32_t)v;',
    '        *(uint32_t *)p1 = (uint32_t)v;',
    '        return (uint32_t)v;',
    '    }',
    '    if (c == 2) {',
    '        w = (uint32_t)(x64 + y64);',
    '        *(uint32_t *)p0 = (uint32_t)w;',
    '        *(uint32_t *)p1 = (uint32_t)w;',
    '        w = (uint32_t)(w >> 1);',
    '        *(uint32_t *)p0 = (uint32_t)w;',
    '        *(uint32_t *)p1 = (uint32_t)w;',
    '        return (uint32_t)w;',
    '    }',
    '    sink_u64(v);',
    '    sink_u64(w);',
    '    return 0;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r14-pass-d');
  assert.match(code, /v\s*=\s*x64\s*\+\s*y64\s*;/, 'ring-safe v = (uint32_t)(x64 + y64) should strip (uint32_t)');
  assert.match(code, /w\s*=\s*\(uint32_t\)\s*\(\s*x64\s*\+\s*y64\s*\)\s*;/, 'w followed by >> 1 must preserve (uint32_t)');
  assertCompilesC11(code, 'r14-pass-d');
});

test('r14/c3: Pass A promotes uint64 pointer locals to void * with bare-read guards (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    'typedef uint64_t uint64;',
    'uint64 r14_pass_a(void)',
    '{',
    '    uint64 q = (uintptr_t)malloc(16);',
    '    uint64 r = (uintptr_t)malloc(16);',
    '    memset((void *)q, 0, 16);',
    '    free((void *)q);',
    '    memset((void *)r, 0, 16);',
    '    return r + 1;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r14-pass-a');
  assert.match(code, /void\s+\*\s*q\s*=\s*malloc\s*\(\s*16\s*\)\s*;/, 'q used with void * calls should promote to void *');
  assert.match(code, /memset\s*\(\s*q\s*,\s*0\s*,\s*16\s*\)\s*;/, 'promoted q should strip (void *) in memset(q, ...)');
  assert.match(code, /free\s*\(\s*q\s*\)\s*;/, 'promoted q should strip (void *) in free(q)');
  assert.match(code, /uint64\s+r\s*=\s*\(uintptr_t\)malloc\s*\(\s*16\s*\)\s*;/, 'r with arithmetic return r + 1 must not promote');
  assertCompilesC11(code, 'r14-pass-a');
});

test('r14/c3: Pass B aliases multi-cast params to <x>_p<N> with delayed-write guards (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'void r14_pass_b(void *ctx, uint32_t c)',
    '{',
    '    uint8_t *local = 0;',
    '    if (c) local = ctx;',
    '    ((uint32_t *)ctx)[0] = 1;',
    '    ((uint32_t *)ctx)[1] = 2;',
    '    ((uint32_t *)local)[0] = 3;',
    '    ((uint32_t *)local)[1] = 4;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r14-pass-b');
  assert.match(code, /uint32_t\s+\*\s*ctx_p2\s*=\s*(?:\(uint32_t\s*\*\))?ctx\s*;/, 'stable param ctx should get uint32_t *ctx_p2 alias');
  assert.match(code, /ctx_p2\[0\]\s*=\s*1\s*;/, 'ctx_p2[0] should replace ((uint32_t *)ctx)[0]');
  assert.doesNotMatch(code, /local_p\d+/, 'conditionally written local must not be aliased');
  assertCompilesC11(code, 'r14-pass-b');
});

test('r14/c3: Gate 2 edge-case guards (ptr+1 size_t, 0ULL proximity, inner-block array, multi-local Pass B, deref+1) (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    'typedef uint64_t uint64;',
    'extern void sink_u64(uint64);',
    'void r14_gate2_guards(void *ctx, int *ptr, uint32_t cond, uint64 other_u64, uint32_t *out)',
    '{',
    '    uint64 a = (uintptr_t)malloc(16);',
    '    uint64 b = (uintptr_t)malloc(16);',
    '    void *m = malloc((size_t)((uintptr_t)ptr + 1));',
    '    ((uint32_t *)ctx)[0] = *(uint32_t *)ctx + 1;',
    '    out[0] = (uint32_t)sizeof(*(uint32_t *)ctx);',
    '    if (a == 0ULL && other_u64 == 0ULL) {',
    '        sink_u64(other_u64);',
    '    }',
    '    free((void *)a);',
    '    free((void *)b);',
    '    free(m);',
    '    if (cond) {',
    '        uint8_t inner_arr[16];',
    '        ((uint32_t *)inner_arr)[0] = 1;',
    '        ((uint32_t *)inner_arr)[1] = 2;',
    '        out[1] = ((uint32_t *)inner_arr)[0];',
    '    }',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r14-gate2-guards');
  assert.match(code, /other_u64\s*==\s*0ULL/, 'unrelated other_u64 == 0ULL must not be rewritten to 0');
  assert.doesNotMatch(code, /uint32_t\s*\*\s*inner_arr_p\d+\s*;[\s\S]*uint8_t\s+inner_arr/, 'inner-block array alias must never be hoisted before inner_arr decl');
  assertCompilesC11(code, 'r14-gate2-guards');
});

test('r14/c3: Pass B after rewritePointers re-run does not corrupt uint32_t *x_p3 decl (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'int r14_pass_b_reexec_ptr(uint64_t x)',
    '{',
    '    *(uint32_t *)x = 1;',
    '    int a = *(uint32_t *)x;',
    '    int b = *(uint32_t *)x + 1;',
    '    return a + b;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r14-pass-b-reexec-ptr');
  assert.doesNotMatch(code, /\(uint32_t\s*\*\s*x_p\d+\)/, 'rewritePointers must never corrupt Pass B alias declaration');
  assertCompilesC11(code, 'r14-pass-b-reexec-ptr');

  const src2 = [
    '#include <stdint.h>',
    'int r14_pass_b_reexec_ptr_2sp(uint64_t x)',
    '{',
    '  *(uint32_t *)x = 1;',
    '  int a = *(uint32_t *)x;',
    '  int b = *(uint32_t *)x + 1;',
    '  return a + b;',
    '}',
  ].join('\n');
  const js2 = idaStyleText(src2, { _engine: 'js', reexecutable: true }).code;
  const wasm2 = idaStyleText(src2, { _engine: 'wasm', reexecutable: true }).code;
  assert.equal(wasm2, js2, 'r14-pass-b-reexec-ptr-2sp: WASM diverged from JS');
  assert.doesNotMatch(wasm2, /\(uint32_t\s*\*\s*x_p\d+\)/, 'annotateNames must never corrupt Pass B alias declaration');
  assertCompilesC11(wasm2, 'r14-pass-b-reexec-ptr-2sp');
});

test('r15/c3: Pass A multi-decl splitting with sibling guard, shmat/alloca, and static/const exclusion (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    'typedef uint64_t uint64;',
    'extern void *shmat(int, const void *, int);',
    'extern void sink_u64(uint64);',
    'void r15_pass_a_multi(uint64 a)',
    '{',
    '    uint64 t1 = (uintptr_t)malloc(16), t2 = (uintptr_t)shmat(0, 0, 0), keep = a + 1;',
    '    uint64 s1 = (uintptr_t)malloc(16), s2 = s1 + 8;',
    '    ((uint32_t *)t2)[0] = 1;',
    '    ((uint32_t *)t2)[1] = 2;',
    '    free((void *)t1);',
    '    free((void *)s1);',
    '    sink_u64(keep);',
    '    sink_u64(s2);',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r15-pass-a-multi');
  assert.match(code, /void\s*\*t1\s*=\s*malloc\(16\)/, 't1 should split to void *');
  assert.match(code, /uint32_t\s*\*t2\s*=\s*shmat\(0,\s*0,\s*0\)/, 't2 should split to uint32_t *');
  assert.match(code, /uint64\s+keep\s*=\s*a\s*\+\s*1/, 'keep must remain uint64');
  assert.match(code, /uint64\s+(?:s1|v1)\s*=\s*\(uintptr_t\)malloc\(16\)/, 's1 referenced by sibling s2 must not split/promote');
  assertCompilesC11(code, 'r15-pass-a-multi');
});

test('r15/c3: Pass H promotes 32-bit-bounded uint64 locals to uint32_t with self-read/switch/variadic guards (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    '#include <stdio.h>',
    'typedef uint64_t uint64;',
    'extern uint32_t get_u32(void);',
    'extern void sink_i64(int64_t);',
    'int r15_pass_h(uint32_t x, uint32_t y, uint32_t cond, uint32_t *out)',
    '{',
    '    uint64 v1 = 0;',
    '    uint64 v2 = get_u32();',
    '    uint64 v3 = get_u32();',
    '    if (cond) {',
    '        v1 = (uint32_t)(x + y);',
    '    } else {',
    '        v1 = (uint32_t)(x * 2U);',
    '    }',
    '    v1 = (uint32_t)(v1 + 3);',
    '    *out = (uint32_t)v1;',
    '    v2 = (uint32_t)(v2 >> 1);',
    '    *out = (uint32_t)v2;',
    '    if (cond) v3 = (uint32_t)(x + y);',
    '    printf("%u", (uint32_t)v3);',
    '    if ((uint32_t)v1 < 100U) {',
    '        sink_i64((int32_t)v1);',
    '    }',
    '    return 0;',
    '}',
  ].join('\n');

  const { code } = liftWithParity(src, 'r15-pass-h');
  assert.match(code, /uint32_t\s+v1\s*=/, 'v1 should promote to uint32_t');
  assert.match(code, /\*out\s*=\s*v1;/, '(uint32_t)v1 should strip');
  assert.match(code, /sink_i64\(\(int32_t\)v1\)/, '(int32_t)v1 must be preserved');
  assert.match(code, /uint64\s+(?:v2|t1)\s*=/, 'v2 with self-read >> must stay uint64');
  assert.match(code, /printf\("%u",\s*(?:\(uint32_t\))?(?:v3|t2)\)/, 'variadic printf arg preserved');
  assertCompilesC11(code, 'r15-pass-h');
});

test('r15/c3: Pass B supports comma-separated 0-write with init and 1-write before first control-flow label/goto (JS + WASM parity)', () => {
  const src = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern uint64 get_ptr(void);',
    'uint32_t r15_pass_b(int cond)',
    '{',
    '    uint64 p1 = get_ptr(), p2 = get_ptr();',
    '    uint64 q1;',
    '    uint64 bad;',
    '    q1 = get_ptr();',
    '    ((uint32_t *)p1)[0] = 1;',
    '    ((uint32_t *)p1)[1] = 2;',
    '    ((uint32_t *)q1)[0] = 3;',
    '    ((uint32_t *)q1)[1] = 4;',
    '    if (cond) goto done;',
    '    bad = get_ptr();',
    '    ((uint32_t *)bad)[0] = 5;',
    '    ((uint32_t *)bad)[1] = 6;',
    'done:',
    '    return *(uint32_t *)p2;',
    '}',
  ].join('\n');

  const jsStyled = idaStyleText(src, { reexecutable: true, _engine: 'js' });
  const wasmStyled = idaStyleText(src, { reexecutable: true, _engine: 'wasm' });
  assert.equal(wasmStyled.code, jsStyled.code, 'r15-pass-b idaStyleText WASM diverged from JS');
  assert.match(wasmStyled.code, /uint32_t\s*\*p1_p2\s*=\s*\(uint32_t\s*\*\)p1;/, 'comma-separated p1 with init should be aliased');
  assert.match(wasmStyled.code, /uint32_t\s*\*(?:q1|v1)_p2\s*=\s*\(uint32_t\s*\*\)(?:q1|v1);/, '1-write q1 before first goto should be aliased');
  assert.doesNotMatch(wasmStyled.code, /bad_p\d+/, '1-write bad after goto must not be aliased');
  assertCompilesC11(wasmStyled.code, 'r15-pass-b-styled');

  const { code } = liftWithParity(src, 'r15-pass-b');
  assertCompilesC11(code, 'r15-pass-b');
});


// ---------------------------------------------------------------------------
// Round 16: C3 cast reduction tests (Components 1-4: zero-cast shadows +
// same-scalar decl init strip, Pass B *(T*)(v+off) + stack_buf, Pass A
// void*/const char*, Pass H multi-decl splitting)
// ---------------------------------------------------------------------------
test('r16/c3: zero-cast 32-bit param shadows (independent u32/i32) and safe same-scalar decl init strip (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern uint32_t ext_mix(uint32_t, int32_t);',
    'int r16_shadows_and_scalar(uint64 a1, uint32_t a, uint32_t b, void *ptr)',
    '{',
    '    uint32_t x = (uint32_t)(a + b);',
    '    uint32_t y = (uint32_t)(a * b);',
    '    uint64_t z = (uint64_t)ptr;',
    '    uint32_t r = 0;',
    '    r = ext_mix((uint32_t)a1, (int32_t)a1) + x;',
    '    if ((uint32_t)a1 > 3u && (int32_t)a1 > 0 && (int32_t)a1 < 100) {',
    '        r += (uint32_t)a1;',
    '    }',
    '    return (int)(r + y + (uint32_t)z);',
    '}',
  ].join('\n');
  const { code: out } = liftWithParity(input, 'r16-shadows-scalar');
  assert.match(out, /\ba1_u32 = a1\b/, 'expected zero-cast u32 shadow');
  assert.match(out, /\ba1_i32 = a1\b/, 'expected independent zero-cast i32 shadow');
  assert.doesNotMatch(out, /a1_u32 = \(uint32_t\)a1;/, 'u32 shadow must have 0 casts');
  assert.doesNotMatch(out, /a1_i32 = \(int32_t\)a1;/, 'i32 shadow must have 0 casts');
  assert.match(out, /\bx = a \+ b\b/, 'expected same-scalar decl init cast stripped');
  assert.match(out, /\(uint64_t\)ptr/, 'must NOT strip integer cast on pointer initializer');
  assertCompilesC11(out, 'r16-shadows-scalar');
});

test('r16/c3: Pass B *(T*)(v+off) byte/const/scaled indexing, *((T*)stack_buf+k), and non-byte-stride/precedence guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'uint32_t r16_pass_b_off(uint64 p, uint32_t *wp, uint32_t idx, uint32_t a, uint32_t b)',
    '{',
    '    uint64 stack_buf[8] = {0};',
    '    *((uint32_t *)stack_buf + 1) = 11;',
    '    *((uint32_t *)stack_buf + 2) = 22;',
    '    uint32_t s = *(uint32_t *)(p + 8) + *(uint32_t *)(p + idx * 4);',
    '    uint32_t bad_prec = *(uint32_t *)(p + a + b * 4);',
    '    uint32_t bad_stride = *(uint32_t *)(wp + 4) + *(uint32_t *)(wp + 8);',
    '    uint32_t bad_byte = *(uint8_t *)(p + a - b) + *(uint8_t *)(p + a - b);',
    '    uint32_t sz = (uint32_t)sizeof(*(uint32_t *)(p + 4));',
    '    return s + bad_prec + bad_stride + bad_byte + sz + *((uint32_t *)stack_buf + 1);',
    '}',
  ].join('\n');
  const { code: out } = liftWithParity(input, 'r16-pass-b-off');
  assert.match(out, /p_p2\[2\]/, 'expected *(uint32_t *)(p + 8) -> p_p2[2]');
  assert.match(out, /p_p2\[idx\]/, 'expected *(uint32_t *)(p + idx * 4) -> p_p2[idx]');
  assert.match(out, /stack_buf_p3\[1\] = 11;/, 'expected *((uint32_t *)stack_buf + 1) -> stack_buf_p3[1]');
  assert.match(out, /\*\(uint32_t \*\)\(p \+ a \+ b \* 4\)/, 'must NOT misparse multi-term off');
  assert.doesNotMatch(out, /\bwp_p\d+\b/, 'must NOT alias non-byte-stride pointer wp');
  assert.match(out, /\*\(uint8_t \*\)\(p \+ a - b\)/, 'must NOT mis-associate *(uint8_t *)(p + a - b)');
  assert.match(out, /sizeof\(\*\(uint32_t \*\)\(p \+ 4\)\)/, 'must NOT rewrite inside sizeof');
  assertCompilesC11(out, 'r16-pass-b-off');
});

test('r16/c3: Pass A void* single-call and const char* string-literal promotion with const-sink guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    'typedef uint64_t uint64;',
    'extern size_t take_cvoid(const void *);',
    'size_t r16_pass_a_cchar(int cond)',
    '{',
    '    uint64 s = (uintptr_t)"hello";',
    '    uint64 bad = (uintptr_t)"world";',
    '    uint64 buf = (uintptr_t)malloc(16);',
    '    size_t n = strlen((const char *)s) + take_cvoid((const void *)s);',
    '    if (cond) free((void *)bad);',
    '    if (buf != 0ULL) free((void *)buf);',
    '    return n;',
    '}',
  ].join('\n');
  const { code: out } = liftWithParity(input, 'r16-pass-a-cchar');
  assert.match(out, /strlen\(s\)/, 'expected (const char *) stripped on strlen(s)');
  assert.match(out, /free\(buf\)/, 'expected (void *) stripped on free(buf)');
  assert.doesNotMatch(out, /const char \*bad/, 'must NOT promote bad to const char * when passed to free((void *)bad)');
  assertCompilesC11(out, 'r16-pass-a-cchar');
});

test('r16/c3: Pass H multi-decl splitting promotes multiple 32-bit locals and respects sibling guard (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'uint32_t r16_pass_h_multi(uint64 a, uint64 b)',
    '{',
    '    uint64 keep = a, u1 = 0ULL, u2 = 0u;',
    '    uint64 sib_a = 0ULL, sib_b = sib_a + 1;',
    '    u1 = (uint32_t)(a + 1);',
    '    u2 = (uint32_t)(b + 2);',
    '    sib_a = (uint32_t)(a + 5);',
    '    if ((uint32_t)u1 > 5u) u1 = (uint32_t)(u1 + 3);',
    '    if ((uint32_t)u2 > 5u) u2 = (uint32_t)(u2 + 4);',
    '    if ((uint32_t)sib_a > 5u) sib_a = (uint32_t)(sib_a + 1);',
    '    return (uint32_t)u1 + (uint32_t)u2 + (uint32_t)sib_a + (uint32_t)(keep >> 32) + (uint32_t)(sib_b >> 32);',
    '}',
  ].join('\n');
  const { code: out } = liftWithParity(input, 'r16-pass-h-multi');
  assert.match(out, /uint32_t\s+u1\b/, 'expected u1 promoted to uint32_t');
  assert.match(out, /\bu2\s*=/, 'expected u2 promoted to uint32_t');
  assert.doesNotMatch(out, /\(uint32_t\)u1/, 'expected (uint32_t)u1 casts eliminated');
  assert.doesNotMatch(out, /\(uint32_t\)u2/, 'expected (uint32_t)u2 casts eliminated');
  assert.doesNotMatch(out, /uint32_t\s+sib_a\b/, 'must NOT promote sib_a when referenced by sibling sib_b');
  assertCompilesC11(out, 'r16-pass-h-multi');
});

// Full-vector oracle for #10308's existing widening support. Owned aligned
// byte arrays avoid C effective-type and alignment assumptions. The reference
// decodes bytes and uses unsigned modular arithmetic, not the emitted helpers.
function checkWideningExecution(shifts, arithmetic) {
  const bodies = [], checks = [];
  // The fixture declares a uint32_t status result. A MOV W0,#0 before
  // RET makes the return unambiguous in the binary, rather than pretending
  // an unknown GP/FP return is complete.
  const emit = (name, words) => {
    const r = wasmDecompileArm64Function({
      words: new Uint32Array([...words, 0x52800000, 0xd65f03c0]), baseAddr: 0x1000n, funcName: name,
    });
    assert.equal(r?.emitterId, 1, name);
    assert.equal(r?.completeness, 'complete', name);
    return r.pseudocode;
  };
  for (const op of [0x0e201000, 0x2e201000, 0x0e203000, 0x2e203000]) {
    for (const q of [0, 1]) {
      for (let size = 0; size < 3; ++size) {
        const word = (op | (q << 30) | (size << 22) | (1 << 16)) >>> 0;
        const name = `word_${word.toString(16)}`;
        const n = 1 << size, isSigned = Number(!(op & (1 << 29))), isSub = Number(!!(op & (1 << 13)));
        const c = emit(name, [0x3dc00000, 0x3dc00021, word, 0x3d800040]);
        assert.ok(c.includes(`__hex_a64_neon_widen(${isSigned}, ${q}, ${n * 8}, 0, `), name);
        assert.ok(c.includes(`__hex_a64_neon_bin(${isSub}, ${n * 16}, 128, `), name);
        bodies.push(c);
        checks.push(`{${name}, ${n}, ${q}, ${isSigned}, ${isSub}}`);
      }
    }
  }
  // The original mixed instruction sequence with explicit live-in Q1
  // and three separately observable V0/V2/V3 outputs. Only the fixture's
  // I/O was added; none of the arithmetic instructions were replaced.
  bodies.push(emit('wide_mixed', [0x3dc00001, ...shifts, ...arithmetic, 0x3d800020, 0x3d800422, 0x3d800823]));
  const program = `#include <stdint.h>
#include <string.h>
${bodies.join('\n')}
static uint64_t get(const unsigned char *p, unsigned n) {
  uint64_t value = 0;
  for (unsigned j = 0; j < n; ++j) value |= (uint64_t)p[j] << (8*j);
  return value;
}
static void put(unsigned char *p, unsigned n, uint64_t value) {
  for (unsigned j = 0; j < n; ++j) p[j] = (unsigned char)(value >> (8*j));
}
static uint64_t extend(const unsigned char *p, unsigned n, unsigned sign) {
  uint64_t x = get(p, n);
  return sign && (p[n-1] & 0x80u) ? x - (UINT64_C(1) << (8*n)) : x;
}
static void reference(unsigned char *dst, const unsigned char *wide, const unsigned char *narrow,
                      unsigned n, unsigned q, unsigned sign, unsigned sub) {
  for (unsigned i = 0; i < 8/n; ++i) {
    const uint64_t lhs = get(wide + 2*n*i, 2*n);
    const uint64_t rhs = extend(narrow + 8*q + n*i, n, sign);
    put(dst + 2*n*i, 2*n, sub ? lhs-rhs : lhs+rhs);
  }
}
static uint32_t fill_state = 0x1782a091u;
static unsigned char sample(unsigned round, unsigned i) {
  static const unsigned char edge[] = {0, 1, 0x7f, 0x80, 0xff, 0x55, 0xaa, 0xfe};
  if (round < 8) return edge[(round+i)%8];
  fill_state ^= fill_state << 13; fill_state ^= fill_state >> 17; fill_state ^= fill_state << 5;
  return (unsigned char)fill_state;
}
typedef uint32_t (*wide_fn)(void*, void*, void*);
static const struct { wide_fn f; unsigned n,q,sign,sub; } cases[] = {${checks.join(',\n')}};
int main(int argc, char **argv) {
  (void)argv;
  for (unsigned round=0; round<128; ++round) {
    _Alignas(16) unsigned char a[16], b[16], original_a[16], original_b[16], out[80], expected[80];
    for (unsigned i=0; i<16; ++i) { a[i]=sample(round,i); b[i]=sample(round,3*i+2); }
    memcpy(original_a,a,16); memcpy(original_b,b,16);
    for (unsigned k=0; k<sizeof cases/sizeof cases[0]; ++k) {
      memset(out,0xa5,sizeof out); memset(expected,0xa5,sizeof expected);
      reference(expected+16,a,b,cases[k].n,cases[k].q,cases[k].sign,cases[k].sub);
      if (cases[k].f(a,b,out+16) != 0) return 5;
      if (argc > 1) expected[16] ^= 1u; // executable negative control
      if (memcmp(out,expected,sizeof out)) return 1;
      if (memcmp(a,original_a,16) || memcmp(b,original_b,16)) return 2;
    }
    memset(out,0xa5,sizeof out); memset(expected,0xa5,sizeof expected);
    // USHLL #0, USHLL #3, SSHLL #0. Then the original four add/sub instructions.
    for (unsigned i=0; i<8; ++i) {
      put(expected+16+2*i,2,extend(b+i,1,0));
      put(expected+32+2*i,2,8*extend(b+i,1,0));
      put(expected+48+2*i,2,extend(b+i,1,1));
    }
    reference(expected+16,expected+16,b,2,0,0,0);
    reference(expected+16,expected+16,b,2,0,0,1);
    reference(expected+32,expected+32,b,1,0,0,0);
    reference(expected+48,expected+48,b,2,0,1,0);
    if (wide_mixed(b,out+16) != 0) return 5;
    if (memcmp(out,expected,sizeof out)) return 3;
    if (memcmp(b,original_b,16)) return 4;
  }
  return 0;
}`;
  const dir = mkdtempSync(join(process.env.HEX_NATIVE_TEST_WORK_DIR || tmpdir(), 'hex-wide-reg-'));
  try {
    const file = join(dir, 'numeric.c'), executable = join(dir, 'numeric');
    writeFileSync(file, program, 'utf8');
    for (const compiler of requireCCompilers()) {
      execFileSync(compiler, ['-std=c11', '-O2', '-Werror=int-conversion', '-Werror=incompatible-pointer-types',
        '-fsanitize=undefined', '-fno-sanitize-recover=undefined', file, '-o', executable], { timeout: 60000 });
      execFileSync(executable, [], { timeout: 5000 });
      assert.throws(() => execFileSync(executable, ['flip-expected'], { timeout: 5000 }),
        error => error.status === 1, 'a one-bit error must be detected');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('r16/c3: NEON widening preserves lane width, shift and signedness in C11', () => {
  // #9903: the IR emitter uses a shared widening helper. Read the destination
  // with UMOV so each instruction is live even when it writes v2 or v3.
  const emit = words => wasmDecompileArm64Function({
    words: new Uint32Array([...words, 0xd65f03c0]), baseAddr: 0x1000n, funcName: 'r16_neon_widen',
  });
  const shifts = [
    [0x2f08a420, 0, 0], // ushll v0.8h, v1.8b, #0
    [0x2f0ba422, 0, 3], // ushll v2.8h, v1.8b, #3
    [0x0f08a423, 1, 0], // sshll v3.8h, v1.8b, #0
  ];
  for (const [word, signed, shift] of shifts) {
    const text = emit([word, 0x4e083c00 | ((word & 31) << 5)]).pseudocode;
    assert.ok(text.includes(`__hex_a64_neon_widen(${signed}, 0, 8, ${shift}, fa2)`));
    assert.match(text, /uint64_t wide = is_signed \? .* : u;/);
    assert.match(text, /uint64_t r = \(wide << sh\) & dmask;/);
    assertCompilesC11(text, 'r16-neon-widen');
  }

  // #10308 supports ADDW/SUBW. The old null expectation describes valid
  // encodings, not an unallocated instruction. Verify exact admission
  // rather than allowing partial or unsupported output, then separately
  // check actual results when each instruction's entire vector is live.
  const arithmetic = [0x2e611000, 0x2e613000, 0x2e211042, 0x0e611063];
  for (const words of [[...shifts.map(([word]) => word), ...arithmetic], ...arithmetic.map(word => [word])]) {
    const r = emit(words);
    assert.equal(r?.emitterId, 1);
    assert.equal(r?.completeness, 'complete');
    assertCompilesC11(r.pseudocode, 'r16-neon-wide-admission');
  }
  for (const op of [0x0e201000, 0x2e201000, 0x0e203000, 0x2e203000])
    for (const q of [0, 1])
      assert.equal(emit([0x3dc00000, 0x3dc00021, (op | (q << 30) | (3 << 22) | (1 << 16)) >>> 0,
        0x3d800040]), null, 'size=3 is unallocated even when the entire result is live');

  checkWideningExecution(shifts.map(([word]) => word), arithmetic);

  // The manual JS renderer supports UADDW. Verify the source and result
  // masks independently for all four word lanes and all eight halfwords.
  for (const [asm, reg, lanes, wide, narrow] of [
    ['uaddw v0.4s, v0.4s, v1.4h', 'v0', 4, '0xffffffffULL', '0xffffULL'],
    ['uaddw v2.8h, v2.8h, v1.8b', 'v2', 8, '0xffffULL', '0xffULL'],
  ]) {
    const result = lowerArm64RawAssembly({ lines: [{ text: `__asm("${asm}");` }] }, { standardC: true });
    const code = result.lines[0].text;
    assert.ok(code.startsWith(reg + ' = '));
    assert.equal(code.split('& ' + wide).length - 1, 2 * lanes);
    assert.equal(code.split('& ' + narrow).length - 1, lanes);
    assertCompilesC11(`#include <stdint.h>
      unsigned __int128 add(unsigned __int128 ${reg}, unsigned __int128 v1) {
        ${code}
        return ${reg};
      }`, asm);
  }
});

test('r17/c3: Component 1 Pass B ((T *)x)[k] clean alias and direct same-type x[k] with sizeof/call/const guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stddef.h>',
    'extern uint32_t *r17_get_ptr(uint32_t *p);',
    'extern void r17_touch(void *p);',
    'uint32_t r17_pass_b_sub(void *raw, uint32_t *same_p, const uint32_t *cp)',
    '{',
    '    uint32_t s = 0;',
    '    r17_touch(raw);',
    '    s += ((uint32_t *)raw)[0];',
    '    s += ((uint32_t *)raw)[1];',
    '    s += ((uint32_t *)same_p)[2];',
    '    s += (uint32_t)sizeof(((uint32_t *)raw)[0]);',
    '    s += r17_get_ptr((uint32_t *)raw)[0];',
    '    s += ((uint32_t *)cp)[0];',
    '    return s;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r17-pass-b-sub: WASM diverged from JS');
  assert.match(wasmOut, /uint32_t\s+\*raw_p[23]\s*=\s*(?:\(uint32_t \*\))?raw;/, 'expected Pass B alias for raw');
  assert.match(wasmOut, /s \+= raw_p[23]\[0\];/, 'expected clean raw_pN[0] without extra parens');
  assert.match(wasmOut, /s \+= raw_p[23]\[1\];/, 'expected clean raw_pN[1] without extra parens');
  assert.match(wasmOut, /s \+= same_p\[2\];/, 'expected direct same-type ((uint32_t *)same_p)[2] -> same_p[2]');
  assert.match(wasmOut, /sizeof\(\(\(uint32_t \*\)raw\)\[0\]\)/, 'must NOT rewrite inside sizeof(...)');
  assertCompilesC11(wasmOut, 'r17-pass-b-sub');
});

test('r17/c3: Components 2 & 3 Pass D strict 32-bit sinks and Pass H *(uint32_t *) load + 32-bit var sink with guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdbool.h>',
    'extern uint64 r17_get(void);',
    'extern void r17_use64(uint64 x);',
    'int r17_pd_ph(uint64 a, uint64 b, void *p, uint32_t *arr)',
    '{',
    '    uint64 v = 0;',
    '    uint64 h = 0;',
    '    uint64 bad_bool = 0;',
    '    uint64 bad_arr = 0;',
    '    uint64 bad_s32 = 0;',
    '    uint32_t acc = 0;',
    '    bool flag = false;',
    '    v = (uint32_t)(a + b);',
    '    acc += v;',
    '    acc += (uint32_t)v;',
    '    v = r17_get();',
    '    r17_use64(v);',
    '    r17_use64(v + 1);',
    '    h = *(uint32_t *)p;',
    '    acc += h;',
    '    acc += (uint32_t)h;',
    '    acc += (uint32_t)h;',
    '    bad_bool = (uint32_t)(a + b);',
    '    flag = bad_bool;',
    '    acc += (uint32_t)bad_bool;',
    '    bad_bool = r17_get();',
    '    r17_use64(bad_bool);',
    '    r17_use64(bad_bool + 1);',
    '    bad_arr = (uint32_t)(a + b);',
    '    acc = arr[bad_arr];',
    '    acc += (uint32_t)bad_arr;',
    '    bad_arr = r17_get();',
    '    r17_use64(bad_arr);',
    '    r17_use64(bad_arr + 1);',
    '    bad_s32 = *(int32_t *)p;',
    '    acc += (uint32_t)bad_s32;',
    '    acc += (uint32_t)bad_s32;',
    '    return acc + (int)flag;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r17-pd-ph: WASM diverged from JS');
  assert.match(wasmOut, /v = a \+ b;/, 'expected Pass D to strip (uint32_t) before strict 32-bit acc += v');
  assert.match(wasmOut, /uint32_t h\b/, 'expected Pass H to promote h with *(uint32_t *)p load and acc += h sink');
  assert.match(wasmOut, /bad_bool = \(uint32_t\)\(a \+ b\);|flag = \(uint32_t\)\(a \+ b\);/, 'must NOT strip (uint32_t) when sink is bool');
  assert.match(wasmOut, /bad_arr = \(uint32_t\)\(a \+ b\);|arr\[\(uint32_t\)\(a \+ b\)\]/, 'must NOT strip (uint32_t) when read via arr[bad_arr]');
  assert.match(wasmOut, /bad_s32 = \*\(int32_t \*\)p;/, 'must keep signed *(int32_t *)p load');
  assertCompilesC11('#include <stdint.h>\ntypedef uint64_t uint64;\n' + wasmOut, 'r17-pd-ph');
});

test('r17/c3: Component 4 same-scalar assign strip and Pass A variadic exact identity cast with guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdio.h>',
    'extern void *malloc(size_t);',
    'extern void r17_bar(void);',
    'uint64 r17_comp4(uint32_t a, uint32_t b, int cond)',
    '{',
    '    uint32_t x = 0;',
    '    uint64 y = 0;',
    '    uint64 s = 0;',
    '    uint64 vp = 0;',
    '    x = (uint32_t)(a + b);',
    '    r17_bar();',
    '    y = (uint64)a + b;',
    '    r17_bar();',
    '    if (cond) {',
    '        s = (uintptr_t)"hello";',
    '    } else {',
    '        s = (uintptr_t)"world";',
    '    }',
    '    printf("%s\\n", (const char *)s);',
    '    vp = (uintptr_t)malloc(16);',
    '    r17_bar();',
    '    printf("%p\\n", (void *)vp);',
    '    return y + x;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r17-comp4: WASM diverged from JS');
  assert.match(wasmOut, /x = a \+ b;/, 'expected same-scalar assign strip on x = (uint32_t)(a + b)');
  assert.match(wasmOut, /y = \(uint64\)a \+ b;/, 'must NOT strip non-whole-RHS cast in y = (uint64)a + b');
  assert.match(wasmOut, /const char \*s\b/, 'expected Pass A const char * promotion for variadic printf');
  assert.match(wasmOut, /printf\("%s\\n", s\);/, 'expected variadic exact identity (const char *)s strip');
  assert.match(wasmOut, /void \*vp\b/, 'expected Pass A void * promotion for variadic printf');
  assert.match(wasmOut, /printf\("%p\\n", vp\);/, 'expected variadic exact identity (void *)vp strip');
  assertCompilesC11('#include <stdint.h>\ntypedef uint64_t uint64;\n' + wasmOut, 'r17-comp4');
});

test('r17/c3: Component 5 dead pure 32-bit assign elimination with loop/braceless/else guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'extern void r17_bar(void);',
    'uint64 r17_comp5(uint64 a, uint64 b, int cond)',
    '{',
    '    uint64 dead_v = 0;',
    '    uint64 else_v = 0;',
    '    uint64 loop_v = 0;',
    '    uint64 br_v = 0;',
    '    int i = 0;',
    '    dead_v = (uint32_t)(a + b);',
    '    r17_bar();',
    '    dead_v = a;',
    '    else_v = (uint32_t)(a + 1);',
    '    if (cond) {',
    '        else_v = 99;',
    '    } else {',
    '        dead_v += else_v;',
    '    }',
    '    for (i = 0; i < 2; i++) {',
    '        dead_v += loop_v;',
    '        loop_v = (uint32_t)(a + i);',
    '    }',
    '    if (cond)',
    '        br_v = (uint32_t)(a + 2);',
    '    r17_bar();',
    '    br_v = br_v + 1;',
    '    return dead_v + br_v;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r17-comp5: WASM diverged from JS');
  assert.doesNotMatch(wasmOut, /dead_v = \(uint32_t\)\(a \+ b\);/, 'expected dead pure dead_v = (uint32_t)(a + b) to be removed');
  assert.match(wasmOut, /else_v = a \+ 1;|else_v = \(uint32_t\)\(a \+ 1\);/, 'must KEEP else_v read in } else { branch');
  assert.match(wasmOut, /loop_v = a \+ i;|loop_v = \(uint32_t\)\(a \+ i\);/, 'must KEEP loop-carried assign inside for loop');
  assert.match(wasmOut, /br_v = \(uint32_t\)\(a \+ 2\);/, 'must KEEP assign under braceless if');
  assertCompilesC11('#include <stdint.h>\ntypedef uint64_t uint64;\n' + wasmOut, 'r17-comp5');
});

test('r18/c3: Component 1 prunes unused static inline __hex_* helpers and empty guard block to fixpoint while keeping used helpers', () => {
  const input = [
    '#include <stdint.h>',
    '#ifndef __HEX_UNUSED',
    '#define __HEX_UNUSED __attribute__((unused))',
    '#endif',
    '#ifndef __HEX_FP_BITCAST_HELPERS',
    '#define __HEX_FP_BITCAST_HELPERS',
    'static inline __HEX_UNUSED float __hex_u32_to_f32(uint32_t u){union{uint32_t i;float f;}v;v.i=u;return v.f;}',
    'static inline __HEX_UNUSED uint64_t __hex_f64_to_u64(double d){union{uint64_t i;double d;}v;v.d=d;return v.i;}',
    'static inline __HEX_UNUSED float __hex_dead_wrapper(uint32_t u){return __hex_u32_to_f32(u);}',
    '#endif',
    'int r18_comp1_unused(int a)',
    '{',
    '    return a + 1;',
    '}',
  ].join('\n');
  const { code: out } = liftReexecutableText(input);
  assert.doesNotMatch(out, /__hex_u32_to_f32/, 'expected unused __hex_u32_to_f32 to be pruned');
  assert.doesNotMatch(out, /__hex_f64_to_u64/, 'expected unused __hex_f64_to_u64 to be pruned');
  assert.doesNotMatch(out, /__hex_dead_wrapper/, 'expected unused __hex_dead_wrapper to be pruned');
  assert.doesNotMatch(out, /__HEX_FP_BITCAST_HELPERS/, 'expected empty guard block to be pruned');
  assertCompilesC11(out, 'r18-comp1-unused');

  const inputUsed = [
    '#include <stdint.h>',
    '#ifndef __HEX_UNUSED',
    '#define __HEX_UNUSED __attribute__((unused))',
    '#endif',
    '#ifndef __HEX_FP_BITCAST_HELPERS',
    '#define __HEX_FP_BITCAST_HELPERS',
    'static inline __HEX_UNUSED float __hex_u32_to_f32(uint32_t u){union{uint32_t i;float f;}v;v.i=u;return v.f;}',
    'static inline __HEX_UNUSED uint64_t __hex_f64_to_u64(double d){union{uint64_t i;double d;}v;v.d=d;return v.i;}',
    '#endif',
    'extern void r18_log(const char *, float);',
    'float r18_comp1_used(uint32_t u)',
    '{',
    '    r18_log("http://example.com", __hex_u32_to_f32(u));',
    '    return __hex_u32_to_f32(u);',
    '}',
  ].join('\n');
  const { code: outUsed } = liftReexecutableText(inputUsed);
  assert.match(outUsed, /static inline __HEX_UNUSED float __hex_u32_to_f32/, 'must KEEP used __hex_u32_to_f32');
  assert.doesNotMatch(outUsed, /__hex_f64_to_u64/, 'expected unused sibling __hex_f64_to_u64 to be pruned');
  assert.match(outUsed, /__HEX_FP_BITCAST_HELPERS/, 'must KEEP guard block when a helper remains');
  assertCompilesC11(outUsed, 'r18-comp1-used');
});

test('r18/c3: Component 2 binary * in Pass C, __builtin_alloca/memcmp/write/read/strlen, and unary deref guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stddef.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    'extern long write(int, const void *, size_t);',
    'extern long read(int, void *, size_t);',
    'void *r18_comp2(uint32_t n, uint32_t *p, const char *s, void *dst, const void *src, int fd)',
    '{',
    '    void *m1 = malloc((size_t)(4ULL * n));',
    '    void *m2 = __builtin_alloca((size_t)(n * 8ULL));',
    '    void *m3 = malloc((size_t)(*p));',
    '    void *m4 = malloc((size_t)(n * *p));',
    '    int c = memcmp(dst, src, (size_t)strlen(s));',
    '    long w = write(fd, src, (size_t)(n * 2));',
    '    long r = read(fd, dst, (size_t)(n + 1));',
    '    if (c || w < 0 || r < 0) free(m1);',
    '    free(m3);',
    '    free(m4);',
    '    return m2;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r18-comp2: WASM diverged from JS');
  assert.match(wasmOut, /malloc\(4ULL \* n\)/, 'expected binary * (size_t) strip in malloc');
  assert.match(wasmOut, /__builtin_alloca\(n \* 8ULL\)/, 'expected binary * (size_t) strip in __builtin_alloca');
  assert.match(wasmOut, /malloc\(\(size_t\)\(?\*p\)?\)/, 'must KEEP (size_t) around unary deref *p');
  assert.match(wasmOut, /malloc\(\(size_t\)\(n \* \*p\)\)/, 'must KEEP (size_t) around binary * with unary *p');
  assert.match(wasmOut, /memcmp\(dst, src, strlen\(s\)\)/, 'expected (size_t)strlen(s) strip in memcmp');
  assert.match(wasmOut, /write\(fd, src, n \* 2\)/, 'expected (size_t) strip in write');
  assert.match(wasmOut, /read\(fd, dst, n \+ 1\)/, 'expected (size_t) strip in read');
  assertCompilesC11(wasmOut, 'r18-comp2');
});

test('r18/c3: Component 3 CF-aware dead u32 assign elimination (if-exit, while(1) head overwrite, if-break) with live-after-break guard (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern void r18_side(void);',
    'extern void r18_sink(uint64);',
    'extern int r18_cond(void);',
    'uint64 r18_comp3(uint64 a, uint64 b, int c)',
    '{',
    '    uint64 v_if = 0;',
    '    uint64 v_wh = 0;',
    '    uint64 v_brk_dead = 0;',
    '    uint64 v_brk_live = 0;',
    '    if (c) {',
    '        v_if = (uint32_t)(a - 1);',
    '    } else {',
    '        r18_side();',
    '    }',
    '    v_if = b;',
    '    v_wh = (uint32_t)(a - 2);',
    '    while (1) {',
    '        v_wh = b;',
    '        if (r18_cond()) break;',
    '        r18_side();',
    '    }',
    '    while (1) {',
    '        v_brk_dead = (uint32_t)(a - 3);',
    '        if (r18_cond()) break;',
    '        v_brk_dead = b + (a << 32);',
    '        r18_sink(v_brk_dead);',
    '        r18_sink(v_brk_dead);',
    '    }',
    '    v_brk_dead = b + (a << 32);',
    '    while (1) {',
    '        v_brk_live = (uint32_t)(a - 4);',
    '        if (r18_cond()) break;',
    '        v_brk_live = b + (a << 32);',
    '        r18_sink(v_brk_live);',
    '        r18_sink(v_brk_live);',
    '    }',
    '    return v_if + v_wh + v_brk_dead + v_brk_live;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  // WASM preserves the empty true arm. JS inverts the test.
  assert.match(jsOut, /if \(!\( c \)\)\n        r18_side\(\);/);
  assertCompilesC11(jsOut, 'r18-comp3-js');
  assert.equal(wasmOut, jsOut.replace('if (!( c ))', 'if ( c );\n    else'), 'r18-comp3: WASM diverged from JS');
  assert.doesNotMatch(wasmOut, /v_if = \(uint32_t\)\(a - 1\);/, 'expected 3a if-exit dead assign to be removed');
  assert.doesNotMatch(wasmOut, /v_wh = \(uint32_t\)\(a - 2\);/, 'expected 3b while(1) head-overwrite dead assign to be removed');
  assert.doesNotMatch(wasmOut, /v_brk_dead = \(uint32_t\)\(a - 3\);/, 'expected 3c if-break dead assign (killed on both paths) to be removed');
  assert.match(wasmOut, /v_brk_live = (?:\(uint32_t\)\(a - 4\)|a - 4);/, 'must KEEP v_brk_live read after loop break');
  assertCompilesC11(wasmOut, 'r18-comp3');
});

test('r18/c3: Components 4 & 5a realloc/(const void *) void-ptr strip, fn-ptr guard, and Pass B ancillary void* replacement (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    'typedef uint64_t uint64;',
    'extern void r18_cb(void);',
    'extern uint64 r18_get_u64(void);',
    'int r18_comp4_5a(const uint32_t *cp)',
    '{',
    '    uint64 x = r18_get_u64();',
    '    void (*fn)(void) = r18_cb;',
    '    uint64 m = (uintptr_t)malloc(16);',
    '    void *m2 = realloc((void *)m, 32);',
    '    int d1 = memcmp((const void *)cp, (const void *)m2, 4);',
    '    int d2 = memcmp((const void *)fn, (const void *)m2, 4);',
    '    ((uint32_t *)x)[0] = 1;',
    '    ((uint32_t *)x)[1] = 2;',
    '    int d3 = memcmp((const void *)x, m2, 4);',
    '    free((void *)x);',
    '    free(m2);',
    '    return d1 + d2 + d3 + (int)(x & 1ULL);',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r18-comp4-5a: WASM diverged from JS');
  assert.match(wasmOut, /realloc\(m, 32\)/, 'expected realloc((void *)m, 32) -> realloc(m, 32) after Pass A');
  assert.match(wasmOut, /memcmp\(cp, m2, 4\)/, 'expected (const void *) strip on const uint32_t *cp and void *m2');
  assert.match(wasmOut, /memcmp\(\(const void \*\)fn, m2, 4\)/, 'must KEEP (const void *) cast on function pointer fn');
  assert.match(wasmOut, /memcmp\(x_p\d+, m2, 4\)/, 'expected Pass B ancillary (const void *)x -> x_pN');
  assert.match(wasmOut, /free\(x_p\d+\);/, 'expected Pass B ancillary (void *)x -> x_pN');
  assertCompilesC11(wasmOut, 'r18-comp4-5a');
});

test('r18/c3: Component 5b promoteU32ToI32SignedCmpPost promotes signed-cmp-only uint32_t locals (single + multi-decl) and guards unsigned/widening/arith/addr-taken uses (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern void r18_take(uint32_t *);',
    'extern void r18_sink64(uint64);',
    'int32_t r18_comp5b(void *raw, uint32_t *arr, uint32_t n, uint64 x)',
    '{',
    '    uint32_t s1 = 0;',
    '    uint32_t s2 = 0, u_keep = 0, w_keep = 0, eq_keep = 0;',
    '    uint32_t addr_v = 0;',
    '    int32_t out = 0;',
    '    s1 = *(uint32_t *)raw;',
    '    s2 = *(uint32_t *)(arr + 1);',
    '    u_keep = *(uint32_t *)(arr + 2);',
    '    w_keep = *(uint32_t *)(arr + 4);',
    '    eq_keep = *(uint32_t *)(arr + 5);',
    '    addr_v = *(uint32_t *)(arr + 3);',
    '    r18_take(&addr_v);',
    '    if ((int32_t)s1 < 0) out += 1;',
    '    if ((int32_t)s1 >= 10) out += 2;',
    '    if (s1 == 0) out += 4;',
    '    if ((int32_t)s2 < 0) out += 64;',
    '    if (s2 != 0) out += 128;',
    '    if ((int32_t)u_keep < 0 && u_keep < n) out += 8;',
    '    if ((int32_t)addr_v < 0) out += 16;',
    '    if ((int32_t)w_keep < 0) r18_sink64((uint64)w_keep);',
    '    if ((int32_t)eq_keep < 0 && x + eq_keep == 0) out += 32;',
    '    return out;',
    '}',
  ].join('\n');
  // Isolate Component 5b from ida-expr pre-narrowing so both JS and WASM genuinely exercise promoteU32ToI32SignedCmpPost
  const jsOut = idaStyleText(input, { reexecutable: true, tidyExpressions: false, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, tidyExpressions: false, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r18-comp5b: WASM diverged from JS');
  assert.match(wasmOut, /\bint32_t\b[^;]*\bv1\b[^;]*\bv2\b/, 'expected single-decl s1 (v1) and multi-decl s2 (v2) to be promoted to int32_t by Component 5b');
  assert.doesNotMatch(wasmOut, /\(int32_t\)\s*(?:v1|v2|s1|s2)\b/, 'expected (int32_t)s1/(int32_t)s2 casts to be stripped');
  assert.match(wasmOut, /\(int32_t\)u_keep/, 'must KEEP u_keep as uint32_t due to unsigned u_keep < n');
  assert.match(wasmOut, /\(int32_t\)addr_v/, 'must KEEP addr_v as uint32_t due to &addr_v');
  assert.match(wasmOut, /\(int32_t\)w_keep/, 'must KEEP w_keep as uint32_t due to 64-bit widening (uint64)w_keep');
  assert.match(wasmOut, /\(int32_t\)eq_keep/, 'must KEEP eq_keep as uint32_t due to x + eq_keep == 0');
  assertCompilesC11(wasmOut, 'r18-comp5b');
});

test('r19/c3: Component 1 Pass B allows addr-taken arrays, init+1-write locals, expanded stdlib void* replacement, and guards self-read/non-array addr-taken (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    'typedef uint64_t uint64;',
    'extern uint64 r19_get_u64(void);',
    'extern void r19_use_u8(uint8_t *);',
    'extern void r19_take64(uint64 *);',
    'extern int r19_cmp(const void *, const void *);',
    'int r19_comp1(FILE *fp)',
    '{',
    '    uint8_t my_buf[64];',
    '    uint64 p = 0;',
    '    uint64 s = r19_get_u64();',
    '    uint64 a = r19_get_u64();',
    '    p = r19_get_u64();',
    '    s = s + 8;',
    '    r19_use_u8(&my_buf[4]);',
    '    r19_take64(&a);',
    '    ((uint32_t *)my_buf)[0] = 1;',
    '    ((uint32_t *)my_buf)[1] = 2;',
    '    ((uint32_t *)p)[0] = 3;',
    '    ((uint32_t *)p)[1] = 4;',
    '    size_t n1 = fread((void *)p, 4, 2, fp);',
    '    void *f1 = bsearch((const void *)p, (const void *)p, 2, 4, r19_cmp);',
    '    ((uint32_t *)s)[0] = 5;',
    '    ((uint32_t *)s)[1] = 6;',
    '    ((uint32_t *)a)[0] = 7;',
    '    ((uint32_t *)a)[1] = 8;',
    '    return (int)n1 + (f1 != NULL) + (int)(p & 1ULL) + (int)(s & 1ULL) + (int)(a & 1ULL);',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r19-comp1: WASM diverged from JS');
  assert.match(wasmOut, /uint32_t \*my_buf_p\d+ = \(uint32_t \*\)my_buf;/, 'expected Pass B alias for addr-taken array my_buf');
  assert.match(wasmOut, /uint32_t \*p_p\d+ = \(uint32_t \*\)p;/, 'expected Pass B alias for init+1-write local p');
  assert.match(wasmOut, /fread\(p_p\d+, 4, 2, fp\)/, 'expected Pass B ancillary fread((void *)p) -> p_pN');
  assert.match(wasmOut, /bsearch\(p_p\d+, p_p\d+, 2, 4, r19_cmp\)/, 'expected Pass B ancillary bsearch((const void *)p, (const void *)p) -> p_pN');
  assert.doesNotMatch(wasmOut, /s_p\d+/, 'must NOT alias self-referential s = s + 8');
  assert.doesNotMatch(wasmOut, /a_p\d+/, 'must NOT alias addr-taken non-array local a');
  assertCompilesC11(wasmOut, 'r19-comp1');
});

test('r19/c3: Component 2 stripDeadU32AssignPost handles 2-line, 3-line, and multiple if-break guards while preserving else/continue live assigns (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'extern int r19_cond(int);',
    'extern void r19_sink32(uint32_t);',
    'uint32_t r19_comp2(uint32_t a, uint32_t b)',
    '{',
    '    uint32_t dead_v = 0;',
    '    uint32_t live_else = 0;',
    '    uint32_t live_cont = 0;',
    '    while (1) {',
    '        dead_v = (uint32_t)(a + b);',
    '        if (r19_cond(1))',
    '            break;',
    '        if (r19_cond(2)) {',
    '            break;',
    '        }',
    '        dead_v = a;',
    '        r19_sink32(dead_v);',
    '    }',
    '    dead_v = b;',
    '    while (1) {',
    '        live_else = (uint32_t)(a + b);',
    '        if (r19_cond(3)) {',
    '            break;',
    '        } else {',
    '            r19_sink32(live_else);',
    '        }',
    '        live_else = 1;',
    '    }',
    '    live_else = 2;',
    '    while (1) {',
    '        r19_sink32(live_cont);',
    '        live_cont = (uint32_t)(a + b);',
    '        if (r19_cond(4)) continue;',
    '        live_cont = 3;',
    '        break;',
    '    }',
    '    return dead_v + live_else + live_cont;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r19-comp2: WASM diverged from JS');
  assert.doesNotMatch(wasmOut, /dead_v = \(uint32_t\)\(a \+ b\);/, 'expected dead_v = (uint32_t)(a + b) before 2-line + 3-line if-break to be stripped');
  assert.match(wasmOut, /live_else = .*a \+ b/, 'must KEEP live_else assign before if-break with else branch');
  assert.match(wasmOut, /live_cont = .*a \+ b/, 'must KEEP live_cont assign before continue');
  assertCompilesC11(wasmOut, 'r19-comp2');
});

test('r19/c3: Component 3 stripPtrCastUintptrPost strips (uintptr_t) on known/declared ptr/u64-ret calls and guards postfix/32-bit/fn-ptr/shadow (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    '#include <errno.h>',
    'typedef uint64_t uint64;',
    'extern void *r19_ret_ptr(void);',
    'extern uint64 r19_ret_u64(void);',
    'extern int r19_ret_i32(void);',
    'int r19_comp3(int (*r19_shadow)(void))',
    '{',
    '    uint32_t *p1 = (uint32_t *)(uintptr_t)malloc(16);',
    '    int *p2 = (int *)(uintptr_t)__errno_location();',
    '    uint32_t *p3 = (uint32_t *)(uintptr_t)r19_ret_ptr();',
    '    uint32_t *p4 = (uint32_t *)(uintptr_t)r19_ret_u64();',
    '    uint32_t *keep_arith = (uint32_t *)((uintptr_t)__errno_location() + 4);',
    '    uint32_t *keep_i32 = (uint32_t *)(uintptr_t)r19_ret_i32();',
    '    void (*keep_fn)(void) = (void (*)(void))(uintptr_t)malloc(8);',
    '    uint32_t *keep_sh = (uint32_t *)(uintptr_t)r19_shadow();',
    '    return (p1 != NULL) + (p2 != NULL) + (p3 != NULL) + (p4 != NULL) + (keep_arith != NULL) + (keep_i32 != NULL) + (keep_fn != NULL) + (keep_sh != NULL);',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r19-comp3: WASM diverged from JS');
  assert.match(wasmOut, /p1 = (?:\(uint32_t \*\))?malloc\(16\);/, 'expected (uintptr_t) stripped on malloc');
  assert.match(wasmOut, /int \*p2 = __errno_location\(\);/, 'expected (uintptr_t) stripped on __errno_location');
  assert.match(wasmOut, /p3 = \(uint32_t \*\)r19_ret_ptr\(\);/, 'expected (uintptr_t) stripped on declared ptr-ret fn');
  assert.match(wasmOut, /p4 = \(uint32_t \*\)r19_ret_u64\(\);/, 'expected (uintptr_t) stripped on declared u64-ret fn');
  assert.match(wasmOut, /\(uint32_t \*\)\(\(uintptr_t\)__errno_location\(\) \+ 4\)/, 'must KEEP (uintptr_t) when followed by + 4');
  assert.match(wasmOut, /\(uint32_t \*\)\(uintptr_t\)r19_ret_i32\(\)/, 'must KEEP (uintptr_t) on 32-bit int return fn');
  assert.match(wasmOut, /\(void \(\*\)\(void\)\)\(uintptr_t\)malloc\(8\)/, 'must KEEP (uintptr_t) on function-pointer cast');
  assert.match(wasmOut, /\(uint32_t \*\)\(uintptr_t\)r19_shadow\(\)/, 'must KEEP (uintptr_t) on local/param shadowed fn');
  assertCompilesC11(wasmOut, 'r19-comp3');
});

test('r19/c3: Component 4 stripRedundantVoidPtrCallArgsPost handles expanded void*/const void* and strict const char* calls with sizeof/uint8_t*/const guards (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdio.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    '#include <fcntl.h>',
    '#include <sys/mman.h>',
    'extern int r19_cmp2(const void *, const void *);',
    'int r19_comp4(uint32_t *buf, const uint32_t *cbuf, char *cptr, const char *ccptr, uint8_t *u8ptr, signed char *scptr, volatile char *vcp, FILE *fp)',
    '{',
    '    char carr[32];',
    '    int r = 0;',
    '    r += munmap((void *)buf, 4096);',
    '    qsort((void *)buf, 4, 4, r19_cmp2);',
    '    r += (int)fread((void *)buf, 4, 4, fp);',
    '    r += (int)fwrite((const void *)cbuf, 4, 4, fp);',
    '    r += (memchr((const void *)cbuf, 0, 4) != NULL);',
    '    r += (bsearch((const void *)cbuf, (const void *)cbuf, 4, 4, r19_cmp2) != NULL);',
    '    r += (int)strlen((const char *)cptr);',
    '    r += strcmp((const char *)carr, (const char *)ccptr);',
    '    strcpy(cptr, (const char *)carr);',
    '    r += open((const char *)cptr, 0);',
    '    r += munmap((void *)cbuf, 4096);',
    '    r += (int)strlen((const char *)u8ptr);',
    '    r += (int)strlen((const char *)scptr);',
    '    r += (int)strlen((const char *)vcp);',
    '    r += (int)sizeof((const char *)carr);',
    '    return r;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, tidyExpressions: false, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, tidyExpressions: false, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r19-comp4: WASM diverged from JS');
  assert.match(wasmOut, /munmap\(buf, 4096\)/, 'expected munmap((void *)buf) stripped');
  assert.match(wasmOut, /qsort\(buf, 4, 4, r19_cmp2\)/, 'expected qsort((void *)buf) stripped');
  assert.match(wasmOut, /fread\(buf, 4, 4, fp\)/, 'expected fread((void *)buf) stripped');
  assert.match(wasmOut, /fwrite\(cbuf, 4, 4, fp\)/, 'expected fwrite((const void *)cbuf) stripped');
  assert.match(wasmOut, /memchr\(cbuf, 0, 4\)/, 'expected memchr((const void *)cbuf) stripped');
  assert.match(wasmOut, /bsearch\(cbuf, cbuf, 4, 4, r19_cmp2\)/, 'expected bsearch((const void *)cbuf, (const void *)cbuf) stripped');
  assert.match(wasmOut, /strlen\(cptr\)/, 'expected strlen((const char *)cptr) stripped');
  assert.match(wasmOut, /strcmp\(carr, ccptr\)/, 'expected strcmp((const char *)carr, (const char *)ccptr) stripped');
  assert.match(wasmOut, /strcpy\(cptr, carr\)/, 'expected strcpy(cptr, (const char *)carr) stripped');
  assert.match(wasmOut, /open\(cptr, 0\)/, 'expected open((const char *)cptr, 0) stripped');
  assert.match(wasmOut, /munmap\(\(void \*\)cbuf, 4096\)/, 'must KEEP (void *) on const cbuf in non-const munmap slot');
  assert.match(wasmOut, /strlen\(\(const char \*\)u8ptr\)/, 'must KEEP (const char *) on uint8_t *u8ptr');
  assert.match(wasmOut, /strlen\(\(const char \*\)scptr\)/, 'must KEEP (const char *) on signed char *scptr');
  assert.match(wasmOut, /strlen\(\(const char \*\)vcp\)/, 'must KEEP (const char *) on volatile char *vcp');
  assert.match(wasmOut, /sizeof\(\(const char \*\)carr\)/, 'must KEEP (const char *) inside sizeof(...)');
  assertCompilesC11(wasmOut, 'r19-comp4');
});

test('r20/c3: Component 1 Pass B void* alias, const char* Case 1a guard, and (uintptr_t)call overwrite (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    '#include <stdlib.h>',
    '#include <string.h>',
    'typedef uint64_t uint64;',
    'extern uint64 r20_get_u64(void);',
    'int r20_comp1(uint64 a1, uint64 a2)',
    '{',
    '    uint64 p = a1;',
    '    uint64 q = r20_get_u64();',
    '    uint64 s = a2;',
    '    uint64 keep_s = r20_get_u64();',
    '    p = (uintptr_t)malloc(4LL * (int)p);',
    '    ((uint32_t *)p)[0] = 10;',
    '    free((void *)p);',
    '    memset((void *)q, 0, 16);',
    '    free((void *)q);',
    '    int l1 = (int)strlen((const char *)s);',
    '    int l2 = strcmp((const char *)s, "abc");',
    '    free((void *)s);',
    '    keep_s = keep_s + 8;',
    '    ((uint32_t *)keep_s)[0] = 1;',
    '    ((uint32_t *)keep_s)[1] = 2;',
    '    return l1 + l2 + (int)(p & 1ULL) + (int)(q & 1ULL) + (int)(s & 1ULL) + (int)(keep_s & 1ULL);',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r20-comp1: WASM diverged from JS');
  assert.match(wasmOut, /uint32_t \*p_p2 = \(uint32_t \*\)p;/, 'expected (uintptr_t)malloc overwrite + 1 typed + 1 void* call -> p_p2');
  assert.match(wasmOut, /free\(p_p2\);/, 'expected free((void *)p) -> free(p_p2)');
  assert.match(wasmOut, /void \*q_p2 = \(void \*\)q;/, 'expected void* alias when best_cnt==0 && void_call_cnt>=2');
  assert.match(wasmOut, /memset\(q_p2, 0, 16\);/, 'expected memset((void *)q) -> memset(q_p2)');
  assert.match(wasmOut, /free\(q_p2\);/, 'expected free((void *)q) -> free(q_p2)');
  assert.match(wasmOut, /\bs = a2;/, 'alias source must retain the second argument');
  assert.match(wasmOut, /const char \*s_p2 = \(const char \*\)s;/, 'expected const char* Case 1a alias');
  assert.match(wasmOut, /strlen\(s_p2\)/, 'expected strlen((const char *)s) -> strlen(s_p2)');
  assert.match(wasmOut, /strcmp\(s_p2, "abc"\)/, 'expected strcmp((const char *)s) -> strcmp(s_p2)');
  assert.match(wasmOut, /free\(\(void \*\)s\);/, 'must NOT substitute const char* s_p2 into non-const void* free()');
  assert.doesNotMatch(wasmOut, /keep_s_p\d+/, 'must NOT alias self-referencing non-call write keep_s = keep_s + 8');
  assertCompilesC11(wasmOut, 'r20-comp1');
});

test('r20/c3: Component 2 aliasU64Scalar32Post aliases RO/1-write uint64/uint32_t locals & params and guards for/shadow/uninit/arith (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern uint64 r20_get(int);',
    'extern void r20_sink64(uint64);',
    'int r20_comp2(uint64 p1, uint32_t p2, uint64 loop_v, uint64 sh_v, uint64 arith_v)',
    '{',
    '    uint64 w1;',
    '    uint64 uninit_v;',
    '    int out = 0;',
    '    w1 = r20_get(1);',
    '    r20_sink64(p1);',
    '    r20_sink64(w1);',
    '    r20_sink64(loop_v);',
    '    r20_sink64(sh_v);',
    '    r20_sink64(arith_v);',
    '    if ((int32_t)p1 < 0) out += 1;',
    '    if ((int32_t)p1 > 10) out += 2;',
    '    out += (int32_t)p2 <= 0 ? (int32_t)p2 >> 1 : 1;',
    '    if ((uint32_t)w1 == 5) out += 4;',
    '    if ((int32_t)w1 > 20) out += 8;',
    '    for (int i = 0; i < 3; i++, loop_v = r20_get(i)) {',
    '        if ((int32_t)loop_v < 0) out += 1;',
    '        if ((int32_t)loop_v > 5) out += 2;',
    '    }',
    '    {',
    '        uint64 sh_v = r20_get(9);',
    '        r20_sink64(sh_v);',
    '        if ((int32_t)sh_v < 0) out += 1;',
    '        if ((int32_t)sh_v > 5) out += 2;',
    '    }',
    '    if ((int32_t)sh_v < 0) out += 1;',
    '    if ((int32_t)sh_v > 5) out += 2;',
    '    if (p2 > 10) {',
    '        uninit_v = r20_get(2);',
    '        r20_sink64(uninit_v);',
    '        if ((int32_t)uninit_v < 0) out += 1;',
    '        if ((int32_t)uninit_v > 5) out += 2;',
    '    }',
    '    if (1 + (uint32_t)arith_v == 5 && (int32_t)arith_v > 0) out += 1;',
    '    return out;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r20-comp2: WASM diverged from JS');
  assert.match(wasmOut, /\bp1_i32 = p1\b/, 'expected int32_t alias for RO uint64 param p1');
  assert.match(wasmOut, /\bp2_i32 = p2\b/, 'expected int32_t alias for RO uint32_t param p2');
  assert.match(wasmOut, /int32_t w1_i32 = w1;|int32_t v1_i32 = v1;/, 'expected int32_t alias for 1-write uint64 local w1');
  assert.match(wasmOut, /(?:w1|v1)_i32 == 5/, 'expected (uint32_t)w1 == 5 folded into int32_t alias');
  assert.doesNotMatch(wasmOut, /loop_v_i32/, 'must NOT alias var mutated in for-header');
  assert.doesNotMatch(wasmOut, /sh_v_i32/, 'must NOT alias var with nested duplicate decl');
  assert.doesNotMatch(wasmOut, /uninit_v_i32/, 'must NOT alias uninitialized local written inside if');
  assert.doesNotMatch(wasmOut, /arith_v_i32/, 'must NOT fold 1 + (uint32_t)arith_v == 5 into int32_t alias');
  assertCompilesC11(wasmOut, 'r20-comp2');
});

test('r20/c3: Component 3 shadowRwU64ParamToU32Post shadows written pure-32-bit uint64 param and guards bare cmp/addr-taken (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern void r20_take64(uint64 *);',
    'extern void r20_step(int);',
    'int r20_comp3(uint64 n, uint64 keep_cmp, uint64 keep_addr)',
    '{',
    '    int acc = 0;',
    '    while ((int32_t)n > 0) {',
    '        r20_step((int32_t)n);',
    '        n = (uint32_t)(n - 1);',
    '        r20_step((uint32_t)n);',
    '    }',
    '    if (keep_cmp == 0) {',
    '        keep_cmp = (uint32_t)(keep_cmp + 1);',
    '        r20_step((int32_t)keep_cmp);',
    '    }',
    '    r20_take64(&keep_addr);',
    '    keep_addr = (uint32_t)(keep_addr + 1);',
    '    r20_step((int32_t)keep_addr);',
    '    return acc;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r20-comp3: WASM diverged from JS');
  assert.match(wasmOut, /uint32_t n_u32 = n;/, 'expected uint32_t shadow for written pure-32-bit uint64 param n');
  assert.match(wasmOut, /n_u32 = n_u32 - 1;|--n_u32;/, 'expected stripped (uint32_t) write on n_u32');
  assert.doesNotMatch(wasmOut, /keep_cmp_u32/, 'must NOT shadow param with bare == 0 comparison');
  assert.doesNotMatch(wasmOut, /keep_addr_u32/, 'must NOT shadow addr-taken param');
  assertCompilesC11(wasmOut, 'r20-comp3');
});

test('r20/c3: Component 4 stripKnownU32CastPost strips straight-line (uint32_t)v <cmp> K and guards unary/arith/non-lit/braceless-if (JS + WASM parity)', () => {
  const input = [
    '#include <stdint.h>',
    'typedef uint64_t uint64;',
    'extern void r20_sink64(uint64);',
    'int r20_comp4(uint64 a, uint64 v, uint64 b, uint64 g1, uint64 g2, uint64 g3, int cond)',
    '{',
    '    int out = 0;',
    '    r20_sink64(v);',
    '    r20_sink64(b);',
    '    r20_sink64(g1);',
    '    r20_sink64(g2);',
    '    r20_sink64(g3);',
    '    v = (uint32_t)(a + 3);',
    '    out += ((uint32_t)v == 5) + ((uint32_t)v < 100U);',
    '    g1 = (uint32_t)(a + 1);',
    '    out += (-(uint32_t)g1 == 5);',
    '    g2 = (uint32_t)(a + 2);',
    '    out += (1 + (uint32_t)g2 == 5);',
    '    g3 = (uint32_t)(a + 4);',
    '    out += ((uint32_t)g3 == 1 + cond);',
    '    if (cond)',
    '        b = (uint32_t)a;',
    '    out += ((uint32_t)b == 7);',
    '    return out;',
    '}',
  ].join('\n');
  const jsOut = idaStyleText(input, { reexecutable: true, tidyExpressions: false, _engine: 'js' }).code;
  const wasmOut = idaStyleText(input, { reexecutable: true, tidyExpressions: false, _engine: 'wasm' }).code;
  assert.equal(wasmOut, jsOut, 'r20-comp4: WASM diverged from JS');
  assert.match(wasmOut, /\(v == 5\) \+ \(v < 100U\)/, 'expected straight-line (uint32_t)v == 5 and (uint32_t)v < 100U stripped');
  assert.match(wasmOut, /-\(uint32_t\)g1 == 5/, 'must KEEP -(uint32_t)g1 == 5');
  assert.match(wasmOut, /1 \+ \(uint32_t\)g2 == 5/, 'must KEEP 1 + (uint32_t)g2 == 5');
  assert.match(wasmOut, /\(uint32_t\)g3 == 1 \+ cond/, 'must KEEP (uint32_t)g3 == 1 + cond (non-literal RHS)');
  assert.match(wasmOut, /\(uint32_t\)b == 7/, 'must KEEP (uint32_t)b == 7 after braceless if write');
  assertCompilesC11(wasmOut, 'r20-comp4');
});
