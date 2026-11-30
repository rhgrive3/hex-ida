import test from 'node:test';
import assert from 'node:assert/strict';

import * as mod from '../../js/decompiler/ida-names.js';
import { annotateNames } from '../../js/decompiler/ida-names.js';

function rec(code, extra = {}) {
  return {
    src: null,
    indent: 1,
    code,
    lits: [],
    cmt: '',
    blank: false,
    kind: 'stmt',
    removed: false,
    ...extra,
  };
}

function render(recs) {
  return recs.map((r) => {
    if (r.blank) return '';
    const unmasked = r.code.replace(/__hexlit(\d+)__/g, (_, n) => r.lits[Number(n)] ?? '');
    return unmasked + (r.cmt ? (unmasked ? ' ' : '') + r.cmt : '');
  }).join('\n');
}

test('module contract: exports only annotateNames', () => {
  assert.deepEqual(Object.keys(mod), ['annotateNames']);
  assert.equal(typeof annotateNames, 'function');
});

test('stringAt: rewrites explicit char* casts and pointer call arguments, annotates pointer assignments', () => {
  const strings = new Map([
    [0x3B8n, 'hello %d\n'],
    [0x21B6n, 'HelloWorld'],
    [0x400n, 'world'],
  ]);
  const stringAt = (raw) => {
    const cleaned = String(raw).trim().replace(/^&\s*global_/, '0x').replace(/^global_/, '0x').replace(/[uUlL]+$/, '');
    try { return strings.get(BigInt(cleaned)) ?? null; } catch { return null; }
  };

  const input = [
    rec('v1 = (const char *)0x3B8;'),
    rec('puts((const char *)(uintptr_t)0x400);'),
    rec('printf(0x3B8, v2);'),
    rec('v3 = (unsigned __int64)&global_21B6;'),
    rec('static uint64 global_130A0 = 0x21B6ULL;'),
    rec('if ( v3 == (unsigned __int64)&global_21B6 )'),
  ];

  const out = annotateNames(input, { stringAt });
  assert.ok(Array.isArray(out));
  const text = render(out);
  assert.match(text, /v1 = "hello %d\\n";/);
  assert.match(text, /puts\("world"\);/);
  assert.match(text, /printf\("hello %d\\n", v2\);/);
  assert.match(text, /v3 = \(unsigned __int64\)&global_21B6; \/\/ "HelloWorld"/);
  assert.match(text, /static uint64 global_130A0 = 0x21B6ULL; \/\/ "HelloWorld"/);
  assert.match(text, /if \( v3 == \(unsigned __int64\)&global_21B6 \) \/\/ "HelloWorld"/);

  // Input records must not be mutated, and second pass must be idempotent (returns null).
  assert.equal(input[0].code, 'v1 = (const char *)0x3B8;');
  assert.equal(annotateNames(out, { stringAt }), null);
});

test('MUST NOT rewrite: size arguments and arithmetic/subscript/ordering contexts are never stringified', () => {
  const stringAt = (raw) => (String(raw).includes('320') ? 't\\t' : (String(raw).includes('400') ? '%s' : null));

  const input = [
    rec('v1 = malloc(0x320);'),
    rec('v2 = malloc((size_t)0x320);'),
    rec('v3 = calloc(1, 0x320);'),
    rec('memcpy(dst, src, 0x320);'),
    rec('memset(dst, 0x20, 0x320);'),
    rec('v4 = v1 + 0x320;'),
    rec('v5 = buf[0x320];'),
    rec('if ( v4 < 0x320 )'),
  ];

  // None of the above should be modified or commented as a string.
  const out = annotateNames(input, { stringAt });
  assert.equal(out, null);

  // Variadic snprintf: size arg (index 1) must stay 0x320 while format arg (index 2) becomes "%s".
  const mixed = [rec('snprintf(buf, 0x320, 0x400, v1);')];
  const mixedOut = annotateNames(mixed, { stringAt });
  assert.ok(mixedOut);
  assert.equal(render(mixedOut), 'snprintf(buf, 0x320, "%s", v1);');
});

test('symbolAt: annotates real binary symbols from function, Map, or object without inventing names', () => {
  const symObj = { '4160': 'init_table', '0x130A0': 'g_counter' };
  const symMap = new Map([[0x1040n, 'init_table'], [0x130A0n, 'g_counter']]);
  const symFn = (a) => (BigInt(a) === 0x1040n ? 'init_table' : BigInt(a) === 0x130A0n ? 'g_counter' : null);

  const input = [
    rec('sub_1040(v1);'),
    rec('((void (*)(void))0x1040)();'),
    rec('v2 = global_130A0;'),
    rec('v3 = *(int *)0x130A0;'),
  ];

  for (const symbolAt of [symObj, symMap, symFn]) {
    const out = annotateNames(input, { symbolAt });
    assert.ok(out);
    assert.equal(out[0].cmt, '// init_table');
    assert.equal(out[1].cmt, '// init_table');
    assert.equal(out[2].cmt, '// g_counter');
    assert.equal(out[3].cmt, '// g_counter');
    // Code itself is unchanged (comment-only).
    for (let i = 0; i < input.length; i++) assert.equal(out[i].code, input[i].code);
    // Idempotent.
    assert.equal(annotateNames(out, { symbolAt }), null);
  }
});

test('MUST NOT invent names: unknown sub_/global_/raw calls stay untouched when absent from symbolAt', () => {
  const input = [
    rec('sub_9999(v1);'),
    rec('((void (*)(void))0x9999)();'),
    rec('v2 = global_9999;'),
    rec('v3 = *(int *)0x9999;'),
  ];

  assert.equal(annotateNames(input, {}), null);
  assert.equal(annotateNames(input, { symbolAt: {} }), null);
  assert.equal(annotateNames(input, { symbolAt: () => null }), null);
  assert.equal(annotateNames(input, { symbolAt: { '0x9999': '   ' } }), null);
});

test('readable hex/char constant and limit/mask comments (comment-only)', () => {
  const input = [
    rec('if ( v1 == 0x20 )'),
    rec('if ( v1 >= 0x30 && v1 <= 0x39 )'),
    rec('case 0x41:'),
    rec('if ( v1 == 0x27 )'),
    rec('if ( v1 == 0x5C )'),
    rec('v2 = v1 & 0x80000000;'),
    rec('if ( v3 == 0x7FFFFFFF )'),
    rec('return 0xFFFFFFFF;'),
  ];

  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].cmt, "// ' '");
  assert.equal(out[1].cmt, "// '0', '9'");
  assert.equal(out[2].cmt, "// 'A'");
  assert.equal(out[3].cmt, "// '\\''");
  assert.equal(out[4].cmt, "// '\\\\'");
  assert.equal(out[5].cmt, '// sign bit');
  assert.equal(out[6].cmt, '// INT32_MAX');
  assert.equal(out[7].cmt, '// UINT32_MAX');
  for (let i = 0; i < input.length; i++) assert.equal(out[i].code, input[i].code);
});

test('MUST NOT mis-annotate non-printable hex or logical && as char/bitmask', () => {
  const input = [
    rec('if ( v1 == 0x0A )'),
    rec('if ( v1 == 0x7F )'),
    rec('if ( v1 == 0x00 )'),
    rec('if ( v1 && 0x80000000 )'),
  ];
  assert.equal(annotateNames(input, {}), null);
});

test('normalizes register and stack-slot comments uniformly and skips already-canonical comments', () => {
  const input = [
    rec('unsigned __int64 v1;', { kind: 'decl', cmt: '//   X8  ' }),
    rec('unsigned int v2;', { kind: 'decl', cmt: '//reg: W0' }),
    rec('unsigned __int64 v3;', { kind: 'decl', cmt: '// [sp + 0x001c]' }),
    rec('unsigned __int64 v4;', { kind: 'decl', cmt: '// sp+16' }),
    rec('unsigned __int64 v5;', { kind: 'decl', cmt: '// local_frame_20' }),
    rec('unsigned __int64 v6;', { kind: 'decl', cmt: '// [fp - 8]' }),
    rec('unsigned __int64 v7;', { kind: 'decl', cmt: '// [sp]' }),
  ];

  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].cmt, '// x8');
  assert.equal(out[1].cmt, '// w0');
  assert.equal(out[2].cmt, '// [sp+0x1C]');
  assert.equal(out[3].cmt, '// [sp+0x10]');
  assert.equal(out[4].cmt, '// [sp+0x20]');
  assert.equal(out[5].cmt, '// [fp-0x8]');
  assert.equal(out[6].cmt, '// [sp+0x0]');

  // Already-canonical comments produce null.
  assert.equal(annotateNames(out, {}), null);
});

test('bails cleanly (returns null) on empty or malformed inputs', () => {
  assert.equal(annotateNames(null), null);
  assert.equal(annotateNames([]), null);
  assert.equal(annotateNames([null]), null);
  assert.equal(annotateNames([{ code: 123, lits: [], cmt: '' }]), null);
  assert.equal(annotateNames([{ code: 'v1 = 1;', lits: 'not-an-array', cmt: '' }]), null);
  assert.equal(annotateNames([rec('v1 = 1;')], {}), null);
});

test('drops redundant trailing string comment when the same string is materialized in code', () => {
  const stringAt = (raw) => (String(raw).includes('3177') ? 'BinBench Test Data' : null);
  const input = [
    rec('v1 = (unsigned __int64)fwrite((const void *)&global_3177, 1, 18, (FILE *)v3);', {
      cmt: '// "BinBench Test Data"',
    }),
  ];
  const out = annotateNames(input, { stringAt });
  assert.ok(out);
  assert.equal(render(out), 'v1 = (unsigned __int64)fwrite("BinBench Test Data", 1, 18, (FILE *)v3);');
  assert.equal(annotateNames(out, { stringAt }), null);
});

test('nested calls rewrite pointer string args while keeping non-pointer size args untouched', () => {
  const stringAt = (raw) => {
    const s = String(raw);
    if (s.includes('320')) return 'size-trap';
    if (s.includes('400')) return 'hello';
    if (s.includes('500')) return 'world';
    return null;
  };
  const input = [
    rec('outer(inner(0x400), malloc(0x320));'),
    rec('foo(0x400, bar(0x500), memcpy(dst, src, 0x320));'),
  ];
  const out = annotateNames(input, { stringAt });
  assert.ok(out);
  const text = render(out);
  assert.match(text, /outer\(inner\("hello"\), malloc\(0x320\)\);/);
  assert.match(text, /foo\("hello", bar\("world"\), memcpy\(dst, src, 0x320\)\);/);
  assert.equal(annotateNames(out, { stringAt }), null);
});

test('does not mis-annotate internal __hex_global_XXXX_buf prelude arrays as global_XXXX symbols', () => {
  const symMap = new Map([[0x1F20n, 'g_secret']]);
  const stringAt = (raw) => (String(raw).includes('1F20') ? 'secret' : null);
  const bytes = Array.from({ length: 256 }, () => '0x41').join(', ');
  const input = [
    rec(`static _Alignas(16) uint8_t __hex_global_1F20_buf[256] = { ${bytes} };`),
  ];
  assert.equal(annotateNames(input, { stringAt, symbolAt: symMap }), null);
});

test('scales linearly on 1600-line functions with long lines', () => {
  const stringAt = (raw) => (String(raw).includes('24B0') ? 'entry_fmt' : null);
  const symbolAt = (a) => (BigInt(a) === 0x1040n ? 'helper_fn' : null);
  const bytes = Array.from({ length: 256 }, () => '0x43').join(', ');
  const input = [
    rec(`static _Alignas(16) uint8_t __hex_global_2BB0_buf[256] = { ${bytes} };`),
  ];
  for (let i = 0; i < 1600; i++) {
    if (i % 40 === 0) input.push(rec('x9 = (x0 >> 0) & 0xFFFFFFFFFFFFULL;'));
    else if (i % 40 === 1) input.push(rec('v1 = malloc(0x320);'));
    else if (i % 40 === 2) input.push(rec('sub_1040(v1, 0x24B0);'));
    else if (i % 40 === 3) input.push(rec('if ( v1 == 0x20 )'));
    else input.push(rec(`x8 = x9 + ${i};`));
  }
  const t0 = performance.now();
  const out = annotateNames(input, { stringAt, symbolAt });
  const elapsedMs = performance.now() - t0;
  assert.ok(out);
  assert.equal(out.length, input.length);
  assert.ok(elapsedMs < 250, `expected <250ms for 1600 lines, got ${elapsedMs.toFixed(2)}ms`);
});

test('fortified *_chk calls stringify format/ptr args while protecting flag and size args', () => {
  const stringAt = (raw) => {
    const s = String(raw);
    if (s.includes('320')) return 'size-trap';
    if (s.includes('3B8')) return 'count=%d\n';
    if (s.includes('400')) return '%s';
    return null;
  };
  const input = [
    rec('__printf_chk(1, 0x3B8, v1);'),
    rec('__printf_chk(0x320, 0x3B8, v1);'),
    rec('__snprintf_chk(buf, 0x320, 1, 0x320, 0x400, v1);'),
    rec('__memcpy_chk(dst, src, 0x320, 0x320);'),
  ];
  const out = annotateNames(input, { stringAt });
  assert.ok(out);
  const lines = render(out).split('\n');
  assert.equal(lines[0], '__printf_chk(1, "count=%d\\n", v1);');
  assert.equal(lines[1], '__printf_chk(0x320, "count=%d\\n", v1);');
  assert.equal(lines[2], '__snprintf_chk(buf, 0x320, 1, 0x320, "%s", v1);');
  assert.equal(lines[3], '__memcpy_chk(dst, src, 0x320, 0x320);');
  assert.equal(annotateNames(out, { stringAt }), null);
});

test('straight-line string-pointer variable tracking annotates pointer call uses and resets on control flow/reassignment', () => {
  const strings = new Map([
    [0x2E2Dn, 'CF-L2-03: %d\n'],
    [0x2E4An, 'CF-L2-04: %d\n'],
  ]);
  const stringAt = (raw) => {
    const cleaned = String(raw).trim().replace(/^&\s*global_/, '0x').replace(/^global_/, '0x').replace(/[uUlL]+$/, '');
    try { return strings.get(BigInt(cleaned)) ?? null; } catch { return null; }
  };
  const input = [
    rec('a1 = &global_2E2D;'),
    rec('printf(a1, v2);'),
    rec('__printf_chk(1, a1, 18);'),
    rec('a1 = v9;'),
    rec('printf(a1, v2);'),
    rec('v1 = (const char *)0x2E4A;'),
    rec('if ( cond )'),
    rec('printf(v1, v2);'),
  ];
  const out = annotateNames(input, { stringAt });
  assert.ok(out);
  assert.equal(out[0].cmt, '// "CF-L2-03: %d\\n"');
  assert.equal(out[1].cmt, '// "CF-L2-03: %d\\n"');
  assert.equal(out[2].cmt, '// "CF-L2-03: %d\\n"');
  assert.equal(out[4].cmt, '');
  assert.equal(out[7].cmt, '');
  assert.equal(annotateNames(out, { stringAt }), null);
});

test('annotates 8-byte little-endian ASCII comparisons and clear-sign-bit masks without shift false positives', () => {
  const input = [
    rec('if ( *(_QWORD *)stack_buf == 0x68636E65426E6942ULL )'),
    rec('if ( *(_QWORD *)(stack_buf + 8) != 0x6144207473655420ULL )'),
    rec('if ( v1 == 0x123456789ABCDEF0ULL )'),
    rec('*(_DWORD *)stack_buf = (a1 & ~0xFFC0ULL) | (0x64ULL << 6);'),
    rec('v2 = v1 >> 0x20;'),
    rec('v3 = v1 & 0x7FFFFFFF;'),
  ];
  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].cmt, '// "BinBench"');
  assert.equal(out[1].cmt, '// " Test Da"');
  assert.equal(out[2].cmt, '');
  assert.equal(out[3].cmt, '');
  assert.equal(out[4].cmt, '');
  assert.equal(out[5].cmt, '// clear sign bit');
  assert.equal(annotateNames(out, {}), null);
});

test('compacts local variable vN gaps after dead-var elimination while preserving order, comments, and member accesses', () => {
  const input = [
    rec('unsigned int v4 = op;', { kind: 'decl', cmt: '// w0' }),
    rec('unsigned int v3 = v4;', { kind: 'decl', cmt: '// [sp+0xC]' }),
    rec('unsigned int v2 = 0;', { kind: 'decl', cmt: '// [sp+0x8]' }),
    rec('v2 += v3 + obj->v4 + s.v2 + ns::v3;'),
    rec('return v2;'),
  ];
  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].code, 'unsigned int v3 = op;');
  assert.equal(out[0].cmt, '// w0');
  assert.equal(out[1].code, 'unsigned int v2 = v3;');
  assert.equal(out[1].cmt, '// [sp+0xC]');
  assert.equal(out[2].code, 'unsigned int v1 = 0;');
  assert.equal(out[2].cmt, '// [sp+0x8]');
  assert.equal(out[3].code, 'v1 += v2 + obj->v4 + s.v2 + ns::v3;');
  assert.equal(out[4].code, 'return v1;');
  // Input is not mutated and second pass is idempotent.
  assert.equal(input[0].code, 'unsigned int v4 = op;');
  assert.equal(annotateNames(out, {}), null);
});

test('compacts multi-declarator vN gaps and reserves undeclared/signature vK identifiers to prevent collisions', () => {
  const multi = [
    rec('_DWORD *v1, *v7;', { kind: 'decl' }),
    rec('unsigned int v2, v4, v6;', { kind: 'decl' }),
    rec('v7[0] = v1[0] + v2 + v4 + v6;'),
  ];
  const multiOut = annotateNames(multi, {});
  assert.ok(multiOut);
  assert.equal(multiOut[0].code, '_DWORD *v1, *v5;');
  assert.equal(multiOut[1].code, 'unsigned int v2, v3, v4;');
  assert.equal(multiOut[2].code, 'v5[0] = v1[0] + v2 + v3 + v4;');
  assert.equal(annotateNames(multiOut, {}), null);

  // Signature parameter `v1` must be reserved so local `v2` stays `v2` and `v4` becomes `v3`.
  const reservedSig = [
    rec('int foo(int v1)', { indent: 0, kind: 'sig' }),
    rec('{', { indent: 0 }),
    rec('int v2;', { kind: 'decl' }),
    rec('int v4;', { kind: 'decl' }),
    rec('v2 = v1 + 1;'),
    rec('v4 = v2 * 2;'),
    rec('return v4;'),
    rec('}', { indent: 0 }),
  ];
  const resOut = annotateNames(reservedSig, {});
  assert.ok(resOut);
  assert.equal(resOut[0].code, 'int foo(int v1)');
  assert.equal(resOut[2].code, 'int v2;');
  assert.equal(resOut[3].code, 'int v3;');
  assert.equal(resOut[4].code, 'v2 = v1 + 1;');
  assert.equal(resOut[5].code, 'v3 = v2 * 2;');
  assert.equal(resOut[6].code, 'return v3;');
  assert.equal(annotateNames(resOut, {}), null);

  // Already-contiguous locals produce null (zero churn).
  const clean = [
    rec('int v1;', { kind: 'decl' }),
    rec('int v2;', { kind: 'decl' }),
    rec('return v1 + v2;'),
  ];
  assert.equal(annotateNames(clean, {}), null);
});

test('normalizes mixed arg0..arg7 and a1..a8 parameters across complex C++ signatures and body without inventing names', () => {
  const input = [
    rec("extern uint64 std::forward<int*&>(uint64);", { indent: 0 }),
    rec('// helper functions shown on their own pages: sub_2A48, sub_2A5C', { indent: 0 }),
    rec("unsigned __int64 std::__uniq_ptr_impl<int, test_cpp_smart_ptr()::'lambda'(int*)>::__uniq_ptr_impl<test_cpp_smart_ptr()::'lambda'(int*) const&>(unsigned __int64 arg0, unsigned __int64 a2, unsigned __int64 a3)", { indent: 0 }),
    rec('{', { indent: 0 }),
    rec('unsigned __int64 v2;', { kind: 'decl', cmt: '// x19' }),
    rec('v2 = sub_2A48(arg0, a2, a3);'),
    rec('return v2;'),
    rec('}', { indent: 0 }),
  ];
  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].code, input[0].code);
  assert.equal(out[1].code, input[1].code);
  assert.equal(
    out[2].code,
    "unsigned __int64 std::__uniq_ptr_impl<int, test_cpp_smart_ptr()::'lambda'(int*)>::__uniq_ptr_impl<test_cpp_smart_ptr()::'lambda'(int*) const&>(unsigned __int64 a1, unsigned __int64 a2, unsigned __int64 a3)",
  );
  assert.equal(out[4].code, 'unsigned __int64 v1;');
  assert.equal(out[5].code, 'v1 = sub_2A48(a1, a2, a3);');
  assert.equal(out[6].code, 'return v1;');
  assert.equal(annotateNames(out, {}), null);
});

test('leaves non-mixed arg0..argN signatures untouched and avoids argK -> a{K+1} collisions', () => {
  const pureArg = [
    rec('void sequential_ops(unsigned int arg0, unsigned int arg1)', { indent: 0 }),
    rec('{', { indent: 0 }),
    rec('return arg0 + arg1;'),
    rec('}', { indent: 0 }),
  ];
  assert.equal(annotateNames(pureArg, {}), null);

  // Collision: `a1` already exists in the signature, so `arg0` must NOT be renamed onto `a1`.
  const colliding = [
    rec('int collide(int arg0, int a1, int arg2)', { indent: 0 }),
    rec('{', { indent: 0 }),
    rec('return arg0 + a1 + arg2;'),
    rec('}', { indent: 0 }),
  ];
  const out = annotateNames(colliding, {});
  assert.ok(out);
  assert.equal(out[0].code, 'int collide(int arg0, int a1, int a3)');
  assert.equal(out[2].code, 'return arg0 + a1 + a3;');
  assert.equal(annotateNames(out, {}), null);
});

test('preserves exact binary symbol annotations even when an existing comment contains a longer superstring', () => {
  const symbolAt = new Map([[0x1040n, 'init_table']]);
  const input = [
    rec('sub_1040(v1);', { cmt: '// init_table_helper' }),
  ];
  const out = annotateNames(input, { symbolAt });
  assert.ok(out);
  assert.equal(out[0].cmt, '// init_table_helper; init_table');
  assert.equal(annotateNames(out, { symbolAt }), null);
});

test('v1..vN compaction ignores member/scope accesses, strings, and comments when computing reserved slots', () => {
  const input = [
    rec('int foo(int a1)', { indent: 0, kind: 'sig' }),
    rec('{', { indent: 0 }),
    rec('int v2;', { kind: 'decl' }),
    rec('long double v5;', { kind: 'decl' }),
    rec('// note mentioning v1 and v3'),
    rec('v2 = obj->v1 + s.v3 + ns::v4 + strlen("v1");'),
    rec('v5 = (long double)v2;'),
    rec('return (int)v5;'),
    rec('}', { indent: 0 }),
  ];
  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[2].code, 'int v1;');
  assert.equal(out[3].code, 'long double v2;');
  assert.equal(out[4].code, '// note mentioning v1 and v3');
  assert.equal(out[5].code, 'v1 = obj->v1 + s.v3 + ns::v4 + strlen("v1");');
  assert.equal(out[6].code, 'v2 = (long double)v1;');
  assert.equal(out[7].code, 'return (int)v2;');
  assert.equal(annotateNames(out, {}), null);
});

test('compacts function-pointer local declarations and normalizes mixed function-pointer signature parameters', () => {
  const input = [
    rec('int apply(int (*arg0)(int), int a2)', { indent: 0, kind: 'sig' }),
    rec('{', { indent: 0 }),
    rec('int (*v2)(int) = arg0;', { kind: 'decl' }),
    rec('int v4 = obj->a1 + a2;', { kind: 'decl' }),
    rec('return v2(v4);'),
    rec('}', { indent: 0 }),
  ];
  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].code, 'int apply(int (*a1)(int), int a2)');
  assert.equal(out[2].code, 'int (*v1)(int) = a1;');
  assert.equal(out[3].code, 'int v2 = obj->a1 + a2;');
  assert.equal(out[4].code, 'return v1(v2);');
  assert.equal(annotateNames(out, {}), null);
});

test('annotates helper-page sub_XXXX comments inline without duplicate // and skips generic comment-only lines', () => {
  const symbolAt = new Map([[0x166Cn, 'handle_case_a'], [0x130A0n, 'g_table']]);
  const stringAt = (raw) => (String(raw).includes('3B8') ? 'hello' : null);
  const input = [
    rec('// helper functions shown on their own pages: sub_166C, sub_16A4', { indent: 0 }),
    rec('// unrelated note: global_130A0 == 0x20 and 0x3B8', { indent: 0 }),
    rec('sub_166C(v1);'),
  ];
  const out = annotateNames(input, { symbolAt, stringAt });
  assert.ok(out);
  assert.equal(out[0].code, '// helper functions shown on their own pages: sub_166C (handle_case_a), sub_16A4');
  assert.equal(out[0].cmt, '');
  assert.equal(out[1].code, input[1].code);
  assert.equal(out[1].cmt, '');
  assert.equal(out[2].cmt, '// handle_case_a');
  assert.equal(annotateNames(out, { symbolAt, stringAt }), null);
});

test('tracks typed pointer string declarations without space after *, handles intptr_t casts, and prunes redundant string notes from multi-part comments', () => {
  const strings = new Map([
    [0x3B8n, 'fmt=%d\n'],
    [0x3177n, 'BinBench Test Data'],
  ]);
  const stringAt = (raw) => {
    const cleaned = String(raw).trim().replace(/^&\s*global_/, '0x').replace(/^global_/, '0x').replace(/[uUlL]+$/, '');
    try { return strings.get(BigInt(cleaned)) ?? null; } catch { return null; }
  };
  const input = [
    rec('const char *v1 = (const char *)(intptr_t)0x3B8;'),
    rec('log_pair(__hexlit0__, v1);', { lits: ['"prefix"'] }),
    rec('fwrite((const void *)&global_3177, 1, 18, (FILE *)v3);', { cmt: '// write_helper; "BinBench Test Data"' }),
  ];
  const out = annotateNames(input, { stringAt });
  assert.ok(out);
  assert.equal(render([out[0]]), 'const char *v1 = "fmt=%d\\n";');
  assert.equal(out[1].cmt, '// "fmt=%d\\n"');
  assert.equal(out[2].cmt, '// write_helper');
  assert.equal(render([out[2]]), 'fwrite("BinBench Test Data", 1, 18, (FILE *)v3); // write_helper');
  assert.equal(annotateNames(out, { stringAt }), null);
});

test('normalizes multi-slot comma-separated register and stack-slot comments while preserving canonical and prose comments', () => {
  const input = [
    rec('unsigned int v1, v2;', { kind: 'decl', cmt: '// X8, [sp + 0x001c]' }),
    rec('unsigned int v3, v4;', { kind: 'decl', cmt: '// reg: W0, sp+16' }),
    rec('unsigned int v5, v6;', { kind: 'decl', cmt: '// [sp+0x0], [sp+0x8]' }),
    rec('unsigned int v7;', { kind: 'decl', cmt: '// loop counter, updated below' }),
  ];
  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].cmt, '// x8, [sp+0x1C]');
  assert.equal(out[1].cmt, '// w0, [sp+0x10]');
  assert.equal(out[2], input[2]);
  assert.equal(out[3], input[3]);
  assert.equal(annotateNames(out, {}), null);
});

test('single-pass mixed arg0/a1 + vN compaction handles combined renames and returns null with zero churn on clean functions', () => {
  const input = [
    rec('int combine(int arg0, int a2)', { indent: 0, kind: 'sig' }),
    rec('{', { indent: 0 }),
    rec('int v3 = arg0 + a2;', { kind: 'decl', cmt: '// w8' }),
    rec('return v3;'),
    rec('}', { indent: 0 }),
  ];
  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].code, 'int combine(int a1, int a2)');
  assert.equal(out[2].code, 'int v1 = a1 + a2;');
  assert.equal(out[3].code, 'return v1;');
  assert.equal(annotateNames(out, {}), null);
});

test('decodes OR-folded 8-byte and 7-byte little-endian ASCII XOR memcmp chunks while ignoring overlapping or non-ASCII masks', () => {
  const input = [
    rec('return ((*(_QWORD *)stack_buf ^ (0x6E65426E6942ULL | 0x6863000000000000ULL)) | (*(_QWORD *)(stack_buf + 8) ^ (0x207473655420ULL | 0x6144000000000000ULL)) | (*(_QWORD *)(stack_buf + 11) ^ 0x61746144207473)) == 0 ? 42 : 0xFFFFFFFD;'),
    // Overlapping OR mask must not be folded
    rec('v1 = (x ^ (0x6E65426E6942ULL | 0x0000000000000002ULL)) == 0;'),
    // Non-ASCII bytes must not be annotated
    rec('v2 = (x ^ 0xFF00AA5511223344ULL) == 0;'),
  ];

  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[0].cmt, '// "BinBench", " Test Da", "st Data"');
  assert.equal(out[1].cmt, '');
  assert.equal(out[2].cmt, '');
  assert.equal(annotateNames(out, {}), null, 'second pass must be idempotent');
});

test('preserves loop-invariant string-pointer bindings across do { ... } while clearing mutated bindings', () => {
  const input = [
    rec('v15 = __hexlit0__;', { lits: ['"Thread-%d"'] }),
    rec('v16 = __hexlit0__;', { lits: ['"Mutated-%d"'] }),
    rec('do'),
    rec('{'),
    rec('__snprintf_chk(v3, 16, 1, 16, v15, v10);', { indent: 2 }),
    rec('v16 = next_fmt();', { indent: 2 }),
    rec('__snprintf_chk(v3, 16, 1, 16, v16, v10);', { indent: 2 }),
    rec('}'),
    rec('while ( v12 != v19 );'),
    // After loop ends, v15 is cleared at '}'
    rec('puts(v15);'),
  ];

  const out = annotateNames(input, {});
  assert.ok(out);
  assert.equal(out[4].cmt, '// "Thread-%d"');
  assert.equal(out[6].cmt, '');
  assert.equal(out[9].cmt, '');
  assert.equal(annotateNames(out, {}), null, 'second pass must be idempotent');
});
