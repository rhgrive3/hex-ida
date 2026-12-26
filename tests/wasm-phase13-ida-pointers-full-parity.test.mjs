import test from 'node:test';
import assert from 'node:assert/strict';

import { rewritePointers } from '../js/decompiler/ida-pointers.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { resetAllTelemetry, getWasmCallCounts, getFallbackCounts } from '../js/core/wasm-telemetry.js';

function mkRecs(lines, litsByLine = {}, extraByLine = {}) {
  return lines.map((line, i) => {
    const trimmed = line.trim();
    if (trimmed === '') return { src: '', indent: 0, code: '', blank: true, ...(extraByLine[i] || {}) };
    const indent = (line.match(/^ */)[0].length / 2) | 0;
    return {
      src: line,
      indent,
      code: trimmed,
      lits: litsByLine[i] ?? [],
      cmt: '',
      kind: i === 0 ? 'sig' : undefined,
      ...(extraByLine[i] || {}),
    };
  });
}

function assertParity(name, lines, options = {}, litsByLine = {}, extraByLine = {}, expectFallback = false) {
  const recsJs = mkRecs(lines, litsByLine, extraByLine);
  const recsWasm = mkRecs(lines, litsByLine, extraByLine);
  const snapWasm = JSON.stringify(recsWasm);

  resetAllTelemetry();
  const outJs = rewritePointers(recsJs, { ...options, _engine: 'js' });

  resetAllTelemetry();
  const outWasm = rewritePointers(recsWasm, { ...options, _engine: 'wasm' });
  const tel = { wasmCalls: getWasmCallCounts(), fallbacks: getFallbackCounts() };

  // Strict non-destructive contract on input recs
  assert.equal(JSON.stringify(recsWasm), snapWasm, `${name}: WASM mutated input recs`);
  assert.deepEqual(outWasm, outJs, `${name}: WASM vs JS output mismatch`);

  if (recsWasm.length > 0 && !expectFallback) {
    assert.ok(
      (tel.wasmCalls.ida_pointers_full ?? 0) >= 1,
      `${name}: expected ida_pointers_full telemetry call, got ${JSON.stringify(tel)}`,
    );
    const p13Fallbacks = Object.entries(tel.fallbacks).filter(([k]) => k.startsWith('ida_pointers_full:'));
    assert.equal(p13Fallbacks.length, 0, `${name}: unexpected fallback ${JSON.stringify(p13Fallbacks)}`);
  }
  return { outWasm, tel };
}

test('Phase 13 WASM export hex_pointers_rewrite is present', () => {
  const ex = getHexEngineExports();
  assert.ok(ex && typeof ex.hex_pointers_rewrite === 'function');
});

test('Phase 13 parity: scaled indexing, negative offsets, and component propagation', () => {
  assertParity('scaled-dword', [
    '__int64 sum_arr(unsigned __int64 a1, __int64 a2)',
    '{',
    '  __int64 v1 = 0;',
    '  __int64 v2 = 0;',
    '  while (v1 < a2)',
    '  {',
    '    v2 += *(_DWORD *)(a1 + 4 * v1);',
    '    v2 += *(_DWORD *)(a1 + 4 * v1 - 8);',
    '    ++v1;',
    '  }',
    '  return v2;',
    '}',
  ]);

  assertParity('loop-step-and-end-bound', [
    'void fill_qwords(unsigned __int64 a1, __int64 a2)',
    '{',
    '  unsigned __int64 v1 = a1;',
    '  unsigned __int64 v2 = a1 + 8 * a2;',
    '  while (v1 != v2)',
    '  {',
    '    *(_QWORD *)v1 = 0;',
    '    v1 += 8;',
    '  }',
    '}',
  ]);
});

test('Phase 13 parity: libc pointer args, printf __hexlit, and stringAt edge cases', () => {
  assertParity(
    'printf-hexlit',
    [
      'int log_pair(unsigned __int64 a1, unsigned __int64 a2)',
      '{',
      '  return printf(__hexlit0__, a1, a2);',
      '}',
    ],
    {},
    { 2: ['"%s %p\\n"'] },
  );

  assertParity(
    'printf-global-stringAt-dup-and-nonstring',
    [
      'int log_glob(unsigned __int64 a1, unsigned __int64 a2)',
      '{',
      '  printf(&global_401000, a1, a2);',
      '  printf(&global_401000, a1, a2);',
      '  return printf(&global_402000, a1);',
      '}',
    ],
    {
      stringAt: (addr) => {
        if (addr === 0x401000n) return 'name=%s ptr=%p\n';
        if (addr === 0x402000n) return 12345; // non-string
        return null;
      },
    },
  );

  // > 64-bit global address must fallback cleanly to JS (zero silent diff)
  const { tel } = assertParity(
    'printf-global-overflow-hex-fallback',
    [
      'void f(unsigned __int64 a1)',
      '{',
      '  __printf_chk(1, &global_1FFFFFFFFFFFFFFFF, a1);',
      '}',
    ],
    {
      stringAt: (addr) => (addr === 0x1FFFFFFFFFFFFFFFFn ? '%s' : null),
    },
    {},
    {},
    true,
  );
  assert.ok((tel.fallbacks['ida_pointers_full:global_addr_range'] ?? 0) >= 1);
});

test('Phase 13 parity: uniform byte-array promotion, existingPtr simplification, and const T* LHS', () => {
  assertParity('uniform-stack-buf', [
    'int use_buf(int *a1)',
    '{',
    '  unsigned __int8 stack_buf[32] = {0};',
    '  *(_DWORD *)(stack_buf + 4) = *(_DWORD *)(a1 + 1);',
    '  *(_DWORD *)(stack_buf + 8) = *(_DWORD *)a1;',
    '  foo(stack_buf + 8);',
    '  return *(_DWORD *)stack_buf;',
    '}',
  ]);

  assertParity('const-ptr-lhs-preserved', [
    'void keep_const_lhs(const int *a1)',
    '{',
    '  *(_DWORD *)a1 = *(_DWORD *)a1 + 5;',
    '}',
  ]);
});

test('Phase 13 parity: spill slot 4 patterns and sp frame-pointer local', () => {
  assertParity('spill-raw-stack-and-intermediate-cast', [
    'int f(unsigned __int64 a1)',
    '{',
    '  unsigned __int8 stack_buf[32] = {0};',
    '  *(_QWORD *)(stack_buf + 8) = a1;',
    '  return *(_DWORD *)(uintptr_t)*(_QWORD *)(stack_buf + 8);',
    '}',
  ]);

  assertParity('spill-cast-stack-libc', [
    'int f(unsigned __int64 a1)',
    '{',
    '  unsigned __int8 stack_buf[32] = {0};',
    '  *((_QWORD *)stack_buf + 1) = a1;',
    '  return sscanf(*((_QWORD *)stack_buf + 1), "%d", stack_buf);',
    '}',
  ]);

  assertParity('spill-arr-stack-intermediate-cast', [
    'int f(unsigned __int64 a1)',
    '{',
    '  unsigned __int64 stack_buf[4] = {0};',
    '  stack_buf[0] = a1;',
    '  return *(_DWORD *)(uintptr_t)stack_buf[0];',
    '}',
  ]);

  assertParity('spill-global-slot', [
    'int f(unsigned __int64 a1)',
    '{',
    '  *(_QWORD *)&global_140F0 = a1;',
    '  return *(_DWORD *)*(_QWORD *)&global_140F0;',
    '}',
  ]);

  assertParity('sp-frame-local', [
    'void f(int a1)',
    '{',
    '  unsigned __int64 v2 = 0;',
    '  v2 = sp;',
    '  *(_DWORD *)(v2 - 8) = a1;',
    '}',
  ]);
});

test('Phase 13 parity: mmap/shmat MAP_FAILED, strchr/stpcpy subtraction, and compound sub', () => {
  assertParity('mmap-map-failed-both-forms', [
    'int f(unsigned __int64 a1)',
    '{',
    '  unsigned __int64 v1 = (unsigned __int64)mmap(0, a1, 3, 34, -1, 0);',
    '  if (v1 == -1ULL) return -1;',
    '  if (v1 + 1 != 0) *(_DWORD *)v1 = 1;',
    '  return 0;',
    '}',
  ]);

  assertParity('strchr-stpcpy-and-compound-sub', [
    '__int64 f(unsigned __int64 a1)',
    '{',
    '  unsigned __int64 v1 = (unsigned __int64)strchr(a1, 47);',
    '  if (v1 == 0) return -1;',
    '  v1 -= a1;',
    '  return v1;',
    '}',
  ]);
});

test('Phase 13 parity: C++ thunks, templates, operators, static/std::min guards, main ABI, void* retyping', () => {
  assertParity('fallback-off', [
    'int f(unsigned __int64 a1)',
    '{',
    '  return *(_DWORD *)(a1 + 8);',
    '}',
  ], { fallbackStructPtrs: false });

  assertParity('fallback-on-fnptr', [
    'void run_cb(unsigned __int64 a1)',
    '{',
    '  ((void (*)(void))a1)();',
    '}',
  ]);

  assertParity('cxx-empty-void-method', [
    'void Widget::reset(void)',
    '{',
    '}',
  ]);

  assertParity('cxx-static-and-std-min-guards', [
    'static void Widget::init(void)',
    '{',
    '}',
  ]);

  assertParity('cxx-std-min-free-fn', [
    '__int64 std::min(__int64 a1, __int64 a2)',
    '{',
    '  return a1 < a2 ? a1 : a2;',
    '}',
  ]);

  assertParity('cxx-operator-and-template-stmt-kind', [
    'int Foo<int [], int*&>::operator()(unsigned __int64 a1)',
    '{',
    '  return *(_DWORD *)a1;',
    '}',
  ], {}, {}, { 0: { kind: 'stmt' } });

  assertParity('cxx-operator-prefix-method-name', [
    'int Foo<int, char>::operator_name(unsigned __int64 a1)',
    '{',
    '  return *(_DWORD *)a1;',
    '}',
  ]);

  assertParity('cxx-thunk-and-std-move', [
    '__int64 non-virtual thunk to Base::get(unsigned __int64 a1)',
    '{',
    '  return a1;',
    '}',
  ]);

  assertParity('cxx-zst-move', [
    '__int64 _ZSt4moveIRiEOT_S1_(unsigned __int64 a1)',
    '{',
    '  return a1;',
    '}',
  ]);

  assertParity('main-abi-norm', [
    'int main(int a1)',
    '{',
    '  return 0;',
    '}',
  ]);

  assertParity('void-ptr-retype-with-null-check', [
    'void set_val(void *a1, int a2)',
    '{',
    '  if (a1 == 0) return;',
    '  *(_DWORD *)a1 = a2;',
    '  *(_DWORD *)(a1 + 4) = a2 + 1;',
    '}',
  ]);

  assertParity('void-ptr-mixed-width-reject', [
    'int mixed_void(void *a1)',
    '{',
    '  return *(_DWORD *)a1 + *(_BYTE *)(a1 + 4);',
    '}',
  ]);
});

test('Phase 13 Round 1 cross-review regressions', () => {
  // Lane 3: standalone `unsigned` / `signed` local decl
  assertParity('standalone-unsigned-decl', [
    'int f(unsigned __int64 a1)',
    '{',
    '  unsigned x = 0;',
    '  return *(_DWORD *)(a1 + 4 * x);',
    '}',
  ]);

  // Lane 4: const QWORD store & comparison in LHS must not be mis-matched
  assertParity('const-qword-store-and-cmp-lhs', [
    'void f(unsigned __int64 a1, int b, int c)',
    '{',
    '  *(const _QWORD *)a1 = a1;',
    '  *(_QWORD *)(a1 + (b == c)) = a1;',
    '}',
  ]);

  // Lane 6: conditional 1-line alias, 2-hop typed decl alias, inline return, 0 < a1
  assertParity('cond-alias-and-2hop-decl', [
    'int f(unsigned __int64 a1, int flag)',
    '{',
    '  unsigned __int64 v1 = 0;',
    '  if (flag == 0) v1 = a1;',
    '  unsigned __int64 v2 = v1;',
    '  return *(_DWORD *)v2;',
    '}',
  ]);

  assertParity('inline-direct-return-guard', [
    '__int64 f(unsigned __int64 a1, int cond)',
    '{',
    '  if (cond) return a1;',
    '  return *(_DWORD *)a1;',
    '}',
  ]);

  assertParity('lhs-zero-rel-cmp', [
    'int f(unsigned __int64 a1)',
    '{',
    '  if (0 < a1) return helper(a1);',
    '  return 0;',
    '}',
  ]);

  // Lane 7 & 9: empty if() and single-line braced null early return + removed/lits:undefined
  assertParity('empty-if-and-single-line-brace', [
    'int f(unsigned __int64 a1)',
    '{',
    '  if () return 0;',
    '  if (!a1) { return -1; }',
    '  return 1;',
    '}',
  ], {}, {}, { 2: { lits: undefined }, 4: { removed: false } });
});

test('Phase 13 parity: disqualification, negative guards, and recursive calls', () => {
  assertParity('disq-addr-taken', [
    'int f(unsigned __int64 a1)',
    '{',
    '  take(&a1);',
    '  return *(_DWORD *)a1;',
    '}',
  ]);

  assertParity('recursive-tree', [
    'int walk(unsigned __int64 a1)',
    '{',
    '  if (!a1) return 0;',
    '  return *(_DWORD *)a1 + walk(*(_QWORD *)(a1 + 8));',
    '}',
  ]);

  assertParity('bails-ptr-plus-ptr', [
    'int f(unsigned __int64 a1, unsigned __int64 a2)',
    '{',
    '  return *(_BYTE *)(a1 + a2);',
    '}',
  ]);
});

test('Phase 13 telemetry: _engine=js bypasses WASM cleanly', () => {
  resetAllTelemetry();
  const recs = mkRecs([
    'int f(unsigned __int64 a1)',
    '{',
    '  return *(_DWORD *)a1;',
    '}',
  ]);
  const res = rewritePointers(recs, { _engine: 'js' });
  const tel = { wasmCalls: getWasmCallCounts(), fallbacks: getFallbackCounts() };
  assert.ok(Array.isArray(res));
  assert.equal(tel.wasmCalls.ida_pointers_full ?? 0, 0);
  assert.ok((tel.fallbacks['ida_pointers_full:wasm_disabled'] ?? 0) >= 1);
});

test('#10197: only IDA display widths defer to the declared integer type', () => {
  for (const [decl, cast, fold] of [
    ['int', '_DWORD', true],
    ['short', '_WORD', true],
    ['long long', '_QWORD', true],
    ['signed char', '_BYTE', true],
    ['int128_t', '_OWORD', true],
    ['uint128_t', '_OWORD', true],
    ['__int128_t', '_OWORD', true],
    ['__uint128_t', '_OWORD', true],
    ['__int128_t', '__int128_t', true],
    ['__uint128_t', 'uint128_t', true],
    ['int128_t', '__uint128_t', false],
    ['__uint128_t', 'int128_t', false],
    ['signed char', 'int8_t', true],
    ['uint32_t', 'unsigned int', true],
    ['int32_t', 'uint32_t', false],
    ['uint32_t', 'int32_t', false],
    ['_DWORD', 'int32_t', false],
    ['char', 'signed char', false],
    ['signed char', 'char', false],
    ['volatile int', '_DWORD', false],
    ['int', 'volatile int', false],
    ['float', '_DWORD', false],
    ['short', '_DWORD', false],
  ]) {
    const { outWasm } = assertParity(`${cast} on ${decl}`, [
      `int f(${decl} *p)`, '{',
      `  return *(${cast} *)p < 0 || ((${cast} *)p)[1] >> 2;`, '}',
    ]);
    if (fold) assert.equal(outWasm?.[2].code, 'return *p < 0 || p[1] >> 2;');
    else assert.equal(outWasm, null);
  }

  const writes = [
    '*(_DWORD *)p += 1;',
    '(((_DWORD *)p)[1]) <<= 2;',
    '(*(_DWORD *)p)++;',
    '--((_DWORD *)p)[2];',
  ];
  const { outWasm } = assertParity('const writes', [
    'int f(const int *p)', '{', ...writes, 'return *(_DWORD *)p;', '}',
  ]);
  assert.deepEqual(outWasm.slice(2, -1).map(r => r.code), [...writes, 'return *p;']);

  const strict = assertParity('C11 signedness', [
    'int f(int *p)', '{', 'return *(_DWORD *)p < 0;', '}',
  ], { reexecutable: true });
  assert.equal(strict.outWasm, null);
});
