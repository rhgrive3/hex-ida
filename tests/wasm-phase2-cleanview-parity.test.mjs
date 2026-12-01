import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isTypedefPreludeLine,
  elideDeadStackSpills,
  foldCalleeSavedStackSpills,
  formatCleanViewLines,
  formatCleanViewText,
} from '../js/decompiler/clean-view.js';
import { refineAppleSwiftDecompile } from '../js/decompiler/apple-arc-swift-pass.js';
import { getWasmCallCount, resetAllTelemetry } from '../js/core/hex-engine-bridge.js';

function runBoth(fn) {
  const prev = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    const jsRes = fn();
    resetAllTelemetry();
    globalThis.HEX_ENGINE = 'wasm';
    const wasmRes = fn();
    const count = getWasmCallCount('clean_view');
    return { jsRes, wasmRes, tel: { wasmCalls: { clean_view: count } } };
  } finally {
    if (prev === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prev;
  }
}

test('Phase 2 parity: isTypedefPreludeLine matches JS across all prelude & non-prelude forms', () => {
  const cases = [
    'typedef unsigned char uint8;',
    'typedef signed long long int64_t;',
    'typedef void * id;',
    'typedef void* id;',
    'typedef __UINT64_TYPE__ uint64;',
    'typedef struct Foo Foo_t;',
    'typedef enum Bar Bar_t;',
    'typedef void (*fn_t)(int);',
    'typedef unsigned int my_custom_u32;',
    '  typedef   unsigned   long   int   uintptr_t ; ',
    'int x = 0;',
    '',
  ];
  for (const c of cases) {
    const { jsRes, wasmRes } = runBoth(() => isTypedefPreludeLine(c));
    assert.equal(wasmRes, jsRes, `mismatch for ${JSON.stringify(c)}`);
  }
});

test('Phase 2 parity: elideDeadStackSpills + label guard matches JS', () => {
  const input = [
    { kind: 'stmt', indent: 0, text: 'void f(int a) {', row: 1, addr: 0x1000, note: 'entry', _origIdx: 0 },
    { kind: 'decl', indent: 1, text: 'uint64 var_8;', row: 2, addr: null, note: null, _origIdx: 1 },
    { kind: 'decl', indent: 1, text: 'uint64 var_10;', row: 3, addr: null, note: null, _origIdx: 2 },
    { kind: 'decl', indent: 1, text: 'uint64 var_18;', row: 4, addr: null, note: null, _origIdx: 3 },
    { kind: 'stmt', indent: 1, text: 'var_8 = a + 1;', row: 5, addr: 0x1004, note: null, _origIdx: 4 },
    { kind: 'stmt', indent: 1, text: 'var_10 = foo(a);', row: 6, addr: 0x1008, note: null, _origIdx: 5 },
    { kind: 'stmt', indent: 1, text: 'if (a)', row: 7, addr: 0x100c, note: null, _origIdx: 6 },
    { kind: 'stmt', indent: 2, text: 'var_18 = 7;', row: 8, addr: 0x1010, note: null, _origIdx: 7 },
    { kind: 'stmt', indent: 0, text: 'done:', row: 9, addr: 0x1014, note: null, _origIdx: 8 },
    { kind: 'stmt', indent: 0, text: '}', row: 10, addr: 0x1018, note: null, _origIdx: 9 },
  ];
  const { jsRes, wasmRes, tel } = runBoth(() => elideDeadStackSpills(input));
  assert.deepEqual(wasmRes, jsRes);
  assert.ok((tel.wasmCalls.clean_view || 0) >= 1, 'must record clean_view wasm call');
});

test('Phase 2 parity: foldCalleeSavedStackSpills (non-SSA + SSA + early return + escape) matches JS', () => {
  const nonSsa = [
    'void f(uint64 a1) {',
    '  *(uint64 *)((uintptr_t)(sp) + 0x10) = x19;',
    '  *(uint64 *)((uintptr_t)(sp) + 0x18) = x29;',
    '  *(uint64 *)((uintptr_t)(sp) + 0x20) = x30;',
    '  if (a1 == 0) {',
    '    x19 = *(uint64 *)((uintptr_t)(sp) + 0x10);',
    '    return;',
    '  }',
    '  x19 = *(uint64 *)((uintptr_t)(sp) + 0x10);',
    '  return;',
    '}',
  ];
  const ssa = [
    'uint64 g(uint64 a1) {',
    '  uint64 local_m10;',
    '  uint64 local_x19;',
    '  local_m10 = local_x19;',
    '  uint64 r = a1 + 1;',
    '  local_x19 = local_m10;',
    '  return r;',
    '}',
  ];
  for (const lines of [nonSsa, ssa]) {
    const { jsRes, wasmRes, tel } = runBoth(() => foldCalleeSavedStackSpills(lines));
    assert.deepEqual(wasmRes, jsRes);
    assert.ok((tel.wasmCalls.clean_view || 0) >= 1);
  }
});

test('Phase 2 parity: refineAppleSwiftDecompile (ARC + ObjC stubs/direct/nested + Swift ABI + 4-ABI demangle) matches JS', () => {
  const sample = [
    'id sub_1000(id a1, uint64 swift_self, uint64 *swift_error) {',
    '  id x = _objc_retainAutoreleasedReturnValue(_objc_msgSend$bar:with:(_objc_msgSend$foo(a1), 1, 2));',
    '  id y = objc_msgSend(x, "initWithValue:", 42);',
    '  _Z3addii(1, 2);',
    '  _objc_release(y);',
    '  objc_storeStrong(&x, nil);',
    'lbl:',
    '  _swift_release(a1);',
    '}',
  ].join('\n');

  const { jsRes, wasmRes, tel } = runBoth(() => refineAppleSwiftDecompile(sample));
  assert.deepEqual(wasmRes, jsRes);
  assert.ok((tel.wasmCalls.clean_view || 0) >= 1);
});

test('Phase 2 parity: formatCleanViewText full 5-pass pipeline (incl. UTF-8 semantic-v2 asm collapse) matches JS', () => {
  const sample = [
    'typedef unsigned char uint8;',
    'typedef void * id;',
    'typedef struct KeepMe { int a; } KeepMe;',
    '',
    '',
    'id fn(id self) {',
    '  uint64 var_8;',
    '  var_8 = 123;',
    '  *(uint64 *)((uintptr_t)(sp) + 0x10) = x19;',
    '  __asm("semantic-v2 nop");',
    '  __asm("semantic-v2 nop");',
    '  __asm("semantic-v2 nop");',
    '  id r = _objc_msgSend$baz:(_objc_msgSend$foo(self), 7);',
    '  _objc_release(self);',
    '  x19 = *(uint64 *)((uintptr_t)(sp) + 0x10);',
    '  return r;',
    '}',
  ].join('\n');

  const { jsRes, wasmRes, tel } = runBoth(() => formatCleanViewText(sample));
  assert.deepEqual(wasmRes, jsRes);
  assert.ok(wasmRes.code.includes('/* ×3 */'));
  assert.ok((tel.wasmCalls.clean_view || 0) >= 1);
});

test('Phase 2 parity: formatCleanViewLines preserves line objects and _origIdx metadata', () => {
  const lines = [
    { kind: 'decl', indent: 0, text: 'typedef unsigned long uint64;', row: 0, addr: null, note: null, _origIdx: 0 },
    { kind: 'stmt', indent: 0, text: 'void f(id a) {', row: 1, addr: 0x1000, note: 'fn', _origIdx: 1 },
    { kind: 'stmt', indent: 1, text: '_objc_release(a);', row: 2, addr: 0x1004, note: null, _origIdx: 2 },
    { kind: 'stmt', indent: 1, text: 'return;', row: 3, addr: 0x1008, note: 'ret', _origIdx: 3 },
    { kind: 'stmt', indent: 0, text: '}', row: 4, addr: 0x100c, note: null, _origIdx: 4 },
  ];
  const { jsRes, wasmRes } = runBoth(() => formatCleanViewLines(lines));
  assert.deepEqual(wasmRes, jsRes);
});

test('Phase 2 WASM: in-WASM LLVM Itanium demangler handles std::__1::vector push_back directly', () => {
  const res = refineAppleSwiftDecompile('  ZNSt3__16vectorIiNS_9allocatorIiEEE9push_backERKi(x, 3);');
  assert.equal(res.stats.symbolsDemangled, 1);
  assert.ok(res.code.includes('std::__1::vector<int, std::__1::allocator<int>>::push_back(x, 3);'));
});
