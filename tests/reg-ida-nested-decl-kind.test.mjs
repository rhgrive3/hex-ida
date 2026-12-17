// REG-IDA-NESTED-DECL-KIND: a block-scoped declaration tagged `kind: 'decl'`
// must stay a statement of its own block.
//
// Found by using the app on a clang -O2 ARM64 `fact`: its IR-v2 output carries
// the `__hex_neon_tail_binop` helper, whose `op == 105u && esize == 64u`
// branch declares `uint64_t ua = ..., ub = ...;` and whose loop declares its
// own `uint64_t ua = ...;`. The WASM line classifier tags both lines `decl`;
// the IDA-style lift treated them as one function-scope local and copied the
// loop's initializer into the branch (`i`/`ub` undeclared, the helper no
// longer compiled, and the `src_sh`/`mask2` operands of other branches were
// rewritten too). The fix is `demoteNestedDeclKinds` in
// js/decompiler/ida-style.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liftReexecutableLines, idaStyleLines } from '../js/decompiler/ida-style.js';

const line = ([kind, indent, text]) => ({ kind, indent, text, row: null, addr: null, source: { addresses: [], rows: [] }, note: null });

const HELPER = [
  ['stmt', 0, 'static inline unsigned __int128 h(unsigned op, unsigned q, unsigned __int128 a, unsigned __int128 b, uint64_t mask) {'],
  ['ctrl', 1, 'if (op == 105u) {'],
  ['decl', 2, 'uint64_t ua = (uint64_t)(q ? (a >> 64u) : a), ub = (uint64_t)(q ? (b >> 64u) : b);'],
  ['stmt', 2, 'return (unsigned __int128)ua * ub;'],
  ['ctrl', 1, '}'],
  ['stmt', 1, 'unsigned __int128 out = 0;'],
  ['stmt', 1, 'for (unsigned i = 0; i < 2u; ++i) {'],
  ['decl', 2, 'uint64_t ua = (uint64_t)(a >> (i * 64u)) & mask;'],
  ['stmt', 2, 'out ^= ua;'],
  ['ctrl', 1, '}'],
  ['stmt', 1, 'return out;'],
  ['ctrl', 0, '}'],
];
const TARGET = [
  ['sig', 0, 'uint64_t f(uint64_t a1)'],
  ['ctrl', 0, '{'],
  ['stmt', 1, 'return (uint64_t)h(105u, 0u, a1, a1, 255u);'],
  ['ctrl', 0, '}'],
];

const texts = (lines) => lines.map((l) => (typeof l === 'string' ? l : String(l?.text ?? '')).trim());

test('REG-IDA-NESTED-DECL-KIND: block-local declarations of one name keep their own initializers', () => {
  const out = texts(liftReexecutableLines([...HELPER, ...TARGET].map(line), {}).lines);
  assert.ok(
    out.includes('uint64_t ua = (uint64_t)(q ? (a >> 64u) : a), ub = (uint64_t)(q ? (b >> 64u) : b);'),
    `branch declaration was rewritten:\n${out.join('\n')}`,
  );
  // The loop's declaration still reads the loop's own operands.
  assert.ok(out.some((t) => /^uint64_t ua = \(uint64_t\)\(a >> \(?i \* 64u\)?\) & mask;$/.test(t)), out.join('\n'));
  // Exactly one declaration of `ua` per block, never a copy of the other.
  assert.equal(out.filter((t) => t.startsWith('uint64_t ua = ')).length, 2, out.join('\n'));
});

test('REG-IDA-NESTED-DECL-KIND: function-scope decl kinds and the input objects are unchanged', () => {
  const input = [...HELPER, ...TARGET].map(line);
  const snapshot = JSON.stringify(input);
  idaStyleLines(input, { reexecutable: true, hideCompilePrelude: false, hideHelpers: false });
  assert.equal(JSON.stringify(input), snapshot, 'caller-owned line objects must not be mutated');
  // Negative control: a body-level declaration keeps its function-scope role
  // (its initializer is still folded into the IDA view as before).
  const body = [
    ['sig', 0, 'uint64_t g(uint64_t a1)'],
    ['ctrl', 0, '{'],
    ['decl', 1, 'uint64_t v1 = a1 + 1;'],
    ['stmt', 1, 'return v1;'],
    ['ctrl', 0, '}'],
  ].map(line);
  const outLines = idaStyleLines(body, { hideCompilePrelude: false }).lines;
  const v1Line = outLines.find((l) => /\bv1\b/.test(String(l?.text ?? '')));
  assert.ok(v1Line, JSON.stringify(outLines));
  assert.equal(v1Line.kind, 'decl', 'function-scope declaration must keep kind: decl');
});

test('REG-IDA-NESTED-DECL-KIND: brace-depth tracking ignores indent width, strings/comments, and prelude structs', () => {
  // Missing indent & 2-space indent, plus braces inside string/comment literals.
  const tricky = [
    { kind: 'stmt', text: 'static inline int h2(int x) {' },
    { kind: 'stmt', text: '  const char *s = "}"; /* } */' },
    { kind: 'ctrl', text: '  if (x > 0) {' },
    { kind: 'decl', text: '    int v = x + 1;' },
    { kind: 'stmt', text: '    return v;' },
    { kind: 'ctrl', text: '  }' },
    { kind: 'ctrl', text: '  if (x < 0) {' },
    { kind: 'decl', text: '    int v = x - 1;' },
    { kind: 'stmt', text: '    return v;' },
    { kind: 'ctrl', text: '  }' },
    { kind: 'stmt', text: '  return 0;' },
    { kind: 'ctrl', text: '}' },
    ...TARGET.map(line),
  ];
  const out = texts(liftReexecutableLines(tricky, {}).lines);
  assert.ok(out.includes('int v = x + 1;'), out.join('\n'));
  assert.ok(out.includes('int v = x - 1;'), out.join('\n'));
  assert.equal(out.filter((t) => t.startsWith('int v = ')).length, 2, out.join('\n'));
});

test('REG-IDA-NESTED-DECL-KIND: preserves top-level comma/comment/brace-init decls, Allman prelude struct, and block-comment #', () => {
  const cases = [
    { kind: 'decl', indent: 0, text: 'typedef struct Foo' },
    { kind: 'decl', indent: 0, text: '{' },
    { kind: 'decl', indent: 1, text: '    int a, b;' },
    { kind: 'decl', indent: 0, text: '} Foo;' },
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: '    /* block comment start' },
    { kind: 'stmt', indent: 1, text: '#   end of comment */' },
    { kind: 'decl', indent: 1, text: '    uint64_t v1, v2;' },
    { kind: 'decl', indent: 1, text: '    uint64_t v3; // stack slot' },
    { kind: 'decl', indent: 1, text: '    uint64_t arr[4] = { 0 };' },
    { kind: 'ctrl', indent: 1, text: '    if (a1) {' },
    { kind: 'decl', indent: 2, text: '        uint64_t ua = a1 + 1;' },
    { kind: 'stmt', indent: 2, text: '        return ua;' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'ctrl', indent: 1, text: '    if (a1 > 2) {' },
    { kind: 'decl', indent: 2, text: '        uint64_t ua = a1 + 2;' },
    { kind: 'stmt', indent: 2, text: '        return ua;' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'stmt', indent: 1, text: '    return v1 + v2 + v3 + arr[0];' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const lifted = liftReexecutableLines(cases, {}).lines;
  const out = texts(lifted);
  assert.ok(out.includes('uint64_t ua = a1 + 1;'), out.join('\n'));
  assert.ok(out.includes('uint64_t ua = a1 + 2;'), out.join('\n'));
  assert.equal(out.filter((t) => t.startsWith('uint64_t ua = ')).length, 2, out.join('\n'));
  const findKind = (needle) => lifted.find((l) => typeof l === 'object' && l.text.trim().includes(needle))?.kind;
  assert.equal(findKind('int a, b;'), 'decl', 'Allman prelude struct field stays decl');
  assert.equal(findKind('v1'), 'decl', 'top-level comma decl stays decl');
  assert.equal(findKind('// stack slot'), 'decl', 'top-level commented decl stays decl');
  assert.equal(findKind('arr[4]'), 'decl', 'top-level brace-initialized array stays decl');
});

test('REG-IDA-NESTED-DECL-KIND: hideCompilePrelude strips __hex_alias_u* typedef and trailing #undef in both JS and default engines', async () => {
  const { idaStyleLines } = await import('../js/decompiler/ida-style.js');
  const sample = [
    { kind: 'decl', indent: 0, text: 'typedef uint64 __attribute__((aligned(1), may_alias)) __hex_alias_u64; /* hex: global window alias type */' },
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 4, text: '    return a1;' },
    { kind: 'ctrl', indent: 0, text: '}' },
    { kind: 'decl', indent: 0, text: '#undef global_10000A00 /* hex: global window alias end */' },
  ];
  for (const opts of [{ hideCompilePrelude: true }, { _engine: 'js', hideCompilePrelude: true }]) {
    const out = texts(idaStyleLines(sample, opts).lines).join('\n');
    assert.doesNotMatch(out, /__hex_alias_u64/, out);
    assert.doesNotMatch(out, /#undef\s+global_10000A00/, out);
    assert.match(out, /return a1;/, out);
  }
});

test('REG-IDA-NESTED-DECL-KIND: looksLikeBodyDeclLine guards both shadow ambiguity and brace elision even when kind is stmt', () => {
  const sample = [
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: '    uint64_t x = a1;' },
    { kind: 'ctrl', indent: 1, text: '    if (a1 > 1) {' },
    { kind: 'stmt', indent: 2, text: '        int x = (int)((uintptr_t)x >> 1);' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'ctrl', indent: 1, text: '    if (a1 > 2) {' },
    { kind: 'stmt', indent: 2, text: '        uint64_t tmp = a1 + 3;' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'stmt', indent: 1, text: '    return x;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const out = texts(idaStyleLines(sample, { _engine: 'js', hideCompilePrelude: true }).lines).join('\n');
  assert.match(out, /if \( a1 > 2 \)\n\{/, `brace around decl-like stmt must not be elided:\n${out}`);
});

test('REG-IDA-NESTED-DECL-KIND / A-NEW-6 & A-NEW-7: pointer shadow without space keeps (uintptr_t) cast and multi-line prelude array initializer keeps kind decl', () => {
  // A-NEW-6: `int *x` (no whitespace between `*` and `x`) shadowing `uint64_t x` must NOT strip `(uintptr_t)x >> 1`
  const ptrShadow = [
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t x)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'ctrl', indent: 1, text: '    if (x > 1) {' },
    { kind: 'decl', indent: 2, text: '        int *x = (int *)0;' },
    { kind: 'stmt', indent: 2, text: '        consume((uintptr_t)x >> 1);' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'stmt', indent: 1, text: '    return x;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const liftedShadow = texts(liftReexecutableLines(ptrShadow, {}).lines).join('\n');
  assert.match(liftedShadow, /consume\(\(uintptr_t\)x >> 1\);/, `pointer shadow lost (uintptr_t) cast:\n${liftedShadow}`);

  // A-NEW-7: multi-line prelude array initializer keeps kind: 'decl'
  const multiInit = [
    { kind: 'decl', indent: 0, text: 'static const uint8_t __hex_unk_seg[4] = {' },
    { kind: 'decl', indent: 1, text: '    0x01, 0x02, 0x03, 0x04,' },
    { kind: 'decl', indent: 0, text: '};' },
    { kind: 'sig', indent: 0, text: 'uint64_t g(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'ctrl', indent: 1, text: '    if (a1) {' },
    { kind: 'decl', indent: 2, text: '        _Alignas(16) uint8_t buf[16];' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'stmt', indent: 1, text: '    return a1 + __hex_unk_seg[0];' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const liftedInit = liftReexecutableLines(multiInit, {}).lines;
  const initBodyLine = liftedInit.find((l) => typeof l === 'object' && l.text.includes('0x01, 0x02'));
  assert.equal(initBodyLine?.kind, 'decl', `prelude array initializer body must keep kind decl: ${JSON.stringify(initBodyLine)}`);
  const outInitJs = texts(idaStyleLines(multiInit, { _engine: 'js', hideCompilePrelude: false }).lines).join('\n');
  assert.match(outInitJs, /if \( a1 \)\n\{/, `_Alignas decl in if-body must keep braces (js):\n${outInitJs}`);
  const outInitDefault = texts(idaStyleLines(multiInit, { hideCompilePrelude: false }).lines).join('\n');
  assert.match(outInitDefault, /if \( a1 \)\n\{/, `_Alignas decl in if-body must keep braces (default):\n${outInitDefault}`);
});

test('REG-IDA-NESTED-DECL-KIND / A-NEW-7: C11/GNU declaration forms never lose braces in if/else/while/for (default & JS engines) and compile under clang-18/gcc -O2', () => {
  const decls = [
    ['_Alignas', '_Alignas(16) uint8_t aligned_buf[16];'],
    ['__attribute__', '__attribute__((aligned(16))) uint8_t attr_buf[16];'],
    ['_Thread_local', 'static _Thread_local int tls_slot;'],
    ['_Atomic', '_Atomic int atomic_slot;'],
    ['static', 'static int st_slot;'],
    ['const', 'const int c_slot = 7;'],
    ['volatile', 'volatile int v_slot = 3;'],
    ['register', 'register int r_slot = 1;'],
    ['typedef', 'typedef unsigned int local_u32;'],
    ['struct', 'struct LocalS s_slot;'],
    ['union', 'union LocalU u_slot;'],
    ['enum', 'enum LocalE e_slot;'],
    ['_Static_assert', '_Static_assert(sizeof(uint64_t) == 8, "u64");'],
  ];

  const sample = [
    { kind: 'decl', indent: 0, text: 'struct LocalS { int f; };' },
    { kind: 'decl', indent: 0, text: 'union LocalU { int f; };' },
    { kind: 'decl', indent: 0, text: 'enum LocalE { E0 = 0 };' },
    { kind: 'sig', indent: 0, text: 'uint64_t h(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'decl', indent: 1, text: '    uint64_t acc = a1;' },
  ];
  decls.forEach(([, declText], idx) => {
    const cond = `a1 == ${idx + 1}`;
    if (idx % 4 === 0) {
      sample.push({ kind: 'ctrl', indent: 1, text: `    if (${cond}) {` });
      sample.push({ kind: 'decl', indent: 2, text: `        ${declText}` });
      sample.push({ kind: 'ctrl', indent: 1, text: '    }' });
    } else if (idx % 4 === 1) {
      sample.push({ kind: 'ctrl', indent: 1, text: `    if (${cond}) {` });
      sample.push({ kind: 'stmt', indent: 2, text: '        acc += 1;' });
      sample.push({ kind: 'ctrl', indent: 1, text: '    } else {' });
      sample.push({ kind: 'decl', indent: 2, text: `        ${declText}` });
      sample.push({ kind: 'ctrl', indent: 1, text: '    }' });
    } else if (idx % 4 === 2) {
      sample.push({ kind: 'ctrl', indent: 1, text: `    while (${cond}) {` });
      sample.push({ kind: 'decl', indent: 2, text: `        ${declText}` });
      sample.push({ kind: 'ctrl', indent: 1, text: '    }' });
    } else {
      sample.push({ kind: 'ctrl', indent: 1, text: `    for (uint64_t i = 0; i < 0; ++i) {` });
      sample.push({ kind: 'decl', indent: 2, text: `        ${declText}` });
      sample.push({ kind: 'ctrl', indent: 1, text: '    }' });
    }
  });
  // Negative control: ordinary single statement still has braces elided
  sample.push({ kind: 'ctrl', indent: 1, text: '    if (a1 == 99) {' });
  sample.push({ kind: 'stmt', indent: 2, text: '        acc += 9;' });
  sample.push({ kind: 'ctrl', indent: 1, text: '    }' });
  sample.push({ kind: 'stmt', indent: 1, text: '    return acc;' });
  sample.push({ kind: 'ctrl', indent: 0, text: '}' });

  for (const opts of [{ hideCompilePrelude: false }, { _engine: 'js', hideCompilePrelude: false }]) {
    const outLines = texts(idaStyleLines(sample, opts).lines);
    const outText = outLines.join('\n');
    for (const [label, declText] of decls) {
      const marker = label === '_Static_assert'
        ? '_Static_assert('
        : label === 'typedef'
          ? 'typedef unsigned int local_u32;'
          : declText.split(/\s+/).find((w) => /_slot|_buf/.test(w)).replace(/[;\[].*$/, '');
      const lineIdx = outLines.findIndex((l) => l.includes(marker));
      assert.ok(lineIdx > 0, `missing ${label} declaration in output (${JSON.stringify(opts)}):\n${outText}`);
      assert.equal(outLines[lineIdx - 1], '{', `${label} declaration lost opening brace (${JSON.stringify(opts)}):\n${outText}`);
      assert.equal(outLines[lineIdx + 1], '}', `${label} declaration lost closing brace (${JSON.stringify(opts)}):\n${outText}`);
    }
    // Negative control: ordinary single-statement `if ( a1 == 99 )` elides braces
    assert.match(outText, /if \( a1 == 99 \)\nacc \+= 9;/, `negative control failed (${JSON.stringify(opts)}):\n${outText}`);
  }

  // Compile lifted reexecutable output with both clang-18 -O2 and gcc -O2
  const liftedCode = `#include <stdint.h>\n${texts(liftReexecutableLines(sample, {}).lines).join('\n')}\n`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-nested-decl-'));
  try {
    const cPath = path.join(tmpDir, 'nested_decl.c');
    const objPath = path.join(tmpDir, 'nested_decl.o');
    fs.writeFileSync(cPath, liftedCode, 'utf8');
    for (const cc of ['clang-18', 'gcc']) {
      execFileSync(cc, ['-std=c11', '-O2', '-c', '-Wall', '-Wextra', '-Wno-unused-variable', '-Wno-unused-local-typedefs', '-Wno-unused-local-typedef', cPath, '-o', objPath], {
        stdio: 'pipe',
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('REG-IDA-NESTED-DECL-KIND / A-R2-6: single-line inline block shadow and function-pointer shadow preserve (uintptr_t) in both liftReexecutableLines and idaStyleLines', () => {
  const inlineShadow = [
    { kind: 'sig', indent: 0, text: 'uint64_t f_inline(uint64_t x)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, text: '    if (x > 1) { int *x = (int *)0; consume((uintptr_t)x >> 1); }' },
    { kind: 'stmt', indent: 1, text: '    return x;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const fnPtrShadow = [
    { kind: 'sig', indent: 0, text: 'uint64_t f_fnptr(uint64_t x)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'ctrl', indent: 1, text: '    if (x > 1) {' },
    { kind: 'decl', indent: 2, text: '        void (*x)(void) = 0;' },
    { kind: 'stmt', indent: 2, text: '        consume((uintptr_t)x >> 1);' },
    { kind: 'ctrl', indent: 1, text: '    }' },
    { kind: 'stmt', indent: 1, text: '    return x;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];

  const compiledBodies = [];
  for (const [label, sample] of [['inline', inlineShadow], ['fnptr', fnPtrShadow]]) {
    const lifted = texts(liftReexecutableLines(sample, {}).lines).join('\n');
    assert.match(lifted, /consume\(\(uintptr_t\)x >> 1\);/, `${label} liftReexecutableLines lost (uintptr_t):\n${lifted}`);
    compiledBodies.push(lifted);
    for (const opts of [{ hideCompilePrelude: true }, { _engine: 'js', hideCompilePrelude: true }]) {
      const styled = texts(idaStyleLines(sample, opts).lines).join('\n');
      assert.match(styled, /consume\(\((?:uintptr_t|unsigned __int64)\)x >> 1\);/, `${label} idaStyleLines (${JSON.stringify(opts)}) lost pointer-to-int cast:\n${styled}`);
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-shadow-r2-'));
  try {
    const cPath = path.join(tmpDir, 'shadow.c');
    const objPath = path.join(tmpDir, 'shadow.o');
    fs.writeFileSync(cPath, `#include <stdint.h>\nextern void consume(uint64_t);\n${compiledBodies.join('\n\n')}\n`, 'utf8');
    for (const cc of ['clang-18', 'gcc']) {
      execFileSync(cc, ['-std=c11', '-O2', '-c', '-Wall', '-Wextra', cPath, '-o', objPath], { stdio: 'pipe' });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('REG-IDA-NESTED-DECL-KIND / PR #10074 nightly parity: only shadowing or sole-statement nested declarations leave the WASM core', async () => {
  const { resetAllTelemetry, getWasmCallCount } = await import('../js/core/wasm-telemetry.js');
  // An ordinary loop-body declaration (the phase-15 SUM sample) is handled
  // identically by both engines and must stay on the one-shot WASM core.
  const sum = [
    { kind: 'sig', indent: 0, text: 'uint64 sum_u32(uint64 x0, uint64 x1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'decl', indent: 1, text: 'uint64 x8 = 0;' },
    { kind: 'decl', indent: 1, text: 'uint64 x9 = 0;' },
    { kind: 'ctrl', indent: 1, text: 'do {' },
    { kind: 'decl', indent: 2, text: 'uint32_t w10 = *(uint32_t *)((uintptr_t)(x0) + (x8 << 2));' },
    { kind: 'stmt', indent: 2, text: 'x9 = x9 + (uint64)w10;' },
    { kind: 'stmt', indent: 2, text: 'x8 = x8 + 1;' },
    { kind: 'ctrl', indent: 1, text: '} while (x8 < x1);' },
    { kind: 'stmt', indent: 1, text: 'return x9;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const jsOut = texts(idaStyleLines(sum, { _engine: 'js' }).lines);
  resetAllTelemetry();
  const defOut = texts(idaStyleLines(sum, {}).lines);
  assert.ok(getWasmCallCount('ida_style_full') >= 1, 'a non-shadowing multi-statement nested declaration must use ida_style_full');
  assert.deepEqual(defOut, jsOut);
  // Negative controls: a shadowing declaration and a sole-statement block
  // declaration still take the JS path.
  const shadow = [
    { kind: 'sig', indent: 0, text: 'uint64_t f(uint64_t x)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'ctrl', indent: 1, text: 'if (x > 1) {' },
    { kind: 'decl', indent: 2, text: 'int *x = (int *)0;' },
    { kind: 'stmt', indent: 2, text: 'consume((uintptr_t)x >> 1);' },
    { kind: 'ctrl', indent: 1, text: '}' },
    { kind: 'stmt', indent: 1, text: 'return x;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const sole = [
    { kind: 'sig', indent: 0, text: 'uint64_t g(uint64_t a1)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'ctrl', indent: 1, text: 'if (a1) {' },
    { kind: 'decl', indent: 2, text: 'static int st_slot;' },
    { kind: 'ctrl', indent: 1, text: '}' },
    { kind: 'stmt', indent: 1, text: 'return a1;' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  for (const [label, sample] of [['shadow', shadow], ['sole', sole]]) {
    resetAllTelemetry();
    idaStyleLines(sample, {});
    assert.equal(getWasmCallCount('ida_style_full'), 0, `${label}: must be routed through the JS pass`);
  }
});
