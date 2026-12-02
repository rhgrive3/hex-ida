import test from 'node:test';
import assert from 'node:assert/strict';
import { postprocessWasmGeneralC } from '../js/core/hex-engine-bridge.js';

function makeInt32Rodata(values) {
  const buf = new Uint8Array(values.length * 4);
  const dv = new DataView(buf.buffer);
  for (let i = 0; i < values.length; i += 1) {
    dv.setInt32(i * 4, values[i], true);
  }
  return buf;
}

test('postprocessWasmGeneralC keeps .rodata numeric array as uint8_t buffer across 1-hop C alias copy (loop_break pattern)', () => {
  const roBytes = makeInt32Rodata([10, 20, 30, 40, 50]);
  const sections = [
    { name: '.rodata', address: 0x29D0n, size: BigInt(roBytes.length), offset: 0, writable: false },
  ];
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_29D0_buf[512] = {0};',
    '#define global_29D0 (__hex_global_29D0_buf[0])',
    'int test_copy(void)',
    '{',
    '    uint64 x0 = (uintptr_t)&global_29D0;',
    '    uint64 x3 = x0;',
    '    uint64 x1 = *(uint64 *)x3;',
    '    uint64 x2 = *(uint64 *)(x3 + 8);',
    '    return (int)(x1 + x2);',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(raw, { fileBytes: roBytes, sections });
  assert.match(res.text, /static _Alignas\(16\) uint8_t __hex_global_29D0_buf\[20\] = \{ 0x0a, 0x00, 0x00, 0x00, 0x14,/);
  assert.doesNotMatch(res.text, /#define global_29D0 \("\\n"\[0\]\)/);
});

test('postprocessWasmGeneralC tracks multi-hop cast and offset aliases before numeric deref', () => {
  const roBytes = makeInt32Rodata([10, 20, 30, 40, 50]);
  const sections = [
    { name: '.rodata', address: 0x3000n, size: BigInt(roBytes.length), offset: 0, writable: false },
  ];
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_3000_buf[512] = {0};',
    '#define global_3000 (__hex_global_3000_buf[0])',
    'int test_multihop(void)',
    '{',
    '    uint64 x0 = (uint64)&global_3000;',
    '    uint64 x1 = (uint64)x0;',
    '    uint64 x2 = (uintptr_t)x1 + 8;',
    '    x0 = 0;',
    '    x1 = 0;',
    '    return *(int32_t *)x2;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(raw, { fileBytes: roBytes, sections });
  assert.match(res.text, /static _Alignas\(16\) uint8_t __hex_global_3000_buf\[20\] = \{ 0x0a, 0x00, 0x00, 0x00, 0x14,/);
  assert.doesNotMatch(res.text, /#define global_3000 \("\\n"\[0\]\)/);
});

test('postprocessWasmGeneralC detects self-deref before killing alias variable', () => {
  const roBytes = makeInt32Rodata([10, 20, 30, 40]);
  const sections = [
    { name: '.rodata', address: 0x3100n, size: BigInt(roBytes.length), offset: 0, writable: false },
  ];
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_3100_buf[512] = {0};',
    '#define global_3100 (__hex_global_3100_buf[0])',
    'uint64 test_self_deref(void)',
    '{',
    '    uint64 x0 = (uintptr_t)&global_3100;',
    '    x0 = *(uint64 *)x0;',
    '    return x0;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(raw, { fileBytes: roBytes, sections });
  assert.match(res.text, /static _Alignas\(16\) uint8_t __hex_global_3100_buf\[16\] = \{ 0x0a, 0x00, 0x00, 0x00,/);
  assert.doesNotMatch(res.text, /#define global_3100 \("\\n"\[0\]\)/);
});

test('postprocessWasmGeneralC kills alias on reassignment and still inlines pure C string literals', () => {
  const roBytes = new TextEncoder().encode('Hello, world!\0');
  const sections = [
    { name: '.rodata', address: 0x4000n, size: BigInt(roBytes.length), offset: 0, writable: false },
  ];
  const rawInline = [
    'typedef __UINT64_TYPE__ uint64;',
    'static _Alignas(16) uint64 __hex_global_4000_buf[512] = {0};',
    '#define global_4000 (__hex_global_4000_buf[0])',
    'extern int puts(const char *s);',
    'int test_pure_str(void)',
    '{',
    '    return puts((const char *)&global_4000);',
    '}',
  ].join('\n');

  const resInline = postprocessWasmGeneralC(rawInline, { fileBytes: roBytes, sections });
  assert.match(resInline.text, /puts\("Hello, world!"\)/);
  assert.doesNotMatch(resInline.text, /__hex_global_4000_buf/);
  assert.doesNotMatch(resInline.text, /#define global_4000/);

  // Reassigned alias before unrelated numeric deref must not falsely classify string as numeric array
  const rawKilled = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_4000_buf[512] = {0};',
    '#define global_4000 (__hex_global_4000_buf[0])',
    'uint64 test_killed_alias(uint64 p)',
    '{',
    '    uint64 x0 = (uintptr_t)&global_4000;',
    '    uint64 x3 = x0;',
    '    x0 = p;',
    '    x3 = p;',
    '    return *(uint64 *)x3;',
    '}',
  ].join('\n');

  const resKilled = postprocessWasmGeneralC(rawKilled, { fileBytes: roBytes, sections });
  assert.match(resKilled.text, /#define global_4000 \("Hello, world!"\[0\]\)/);
  assert.doesNotMatch(resKilled.text, /__hex_global_4000_buf/);
});

test('postprocessWasmGeneralC guards ("\\n"[0]) fallback when little-endian int32 rodata escapes without local deref', () => {
  const roBytes = makeInt32Rodata([10, 20, 30, 40]);
  const sections = [
    { name: '.rodata', address: 0x4500n, size: BigInt(roBytes.length), offset: 0, writable: false },
  ];
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_4500_buf[512] = {0};',
    '#define global_4500 (__hex_global_4500_buf[0])',
    'uint64 test_escape(void)',
    '{',
    '    return (uintptr_t)&global_4500;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(raw, { fileBytes: roBytes, sections });
  assert.match(res.text, /static _Alignas\(16\) uint8_t __hex_global_4500_buf\[16\] = \{ 0x0a, 0x00, 0x00, 0x00, 0x14,/);
  assert.doesNotMatch(res.text, /#define global_4500 \("\\n"\[0\]\)/);
});

test('postprocessWasmGeneralC emits (*(uint64 *)__hex_global_*_buf) when .rodata global has non-address value use and >= 8 bytes', () => {
  const roBytes = new TextEncoder().encode('ABCDEFGH\0');
  const sections = [
    { name: '.rodata', address: 0x5000n, size: BigInt(roBytes.length), offset: 0, writable: false },
  ];
  const raw = [
    'typedef __UINT64_TYPE__ uint64;',
    'static _Alignas(16) uint64 __hex_global_5000_buf[512] = {0};',
    '#define global_5000 (__hex_global_5000_buf[0])',
    'uint64 test_non_addr_use(void)',
    '{',
    '    return global_5000;',
    '}',
  ].join('\n');

  const res = postprocessWasmGeneralC(raw, { fileBytes: roBytes, sections });
  assert.match(res.text, /static _Alignas\(16\) uint8_t __hex_global_5000_buf\[9\] = \{ 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x00 \};/);
  assert.match(res.text, /#define global_5000 \(\*\(uint64 \*\)__hex_global_5000_buf\)/);
  assert.doesNotMatch(res.text, /#define global_5000 \("ABCDEFGH"\[0\]\)/);
});

test('postprocessWasmGeneralC tracks typed numeric pointer alias copies (uint32_t *p = (uint32_t *)x0)', () => {
  const roBytes = makeInt32Rodata([10, 20, 30, 40]);
  const sections = [
    { name: '.rodata', address: 0x5100n, size: BigInt(roBytes.length), offset: 0, writable: false },
  ];
  const rawCastDeref = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_5100_buf[512] = {0};',
    '#define global_5100 (__hex_global_5100_buf[0])',
    'uint32_t test_typed_ptr_cast(void)',
    '{',
    '    uint64 x0 = (uintptr_t)&global_5100;',
    '    uint32_t *p = (uint32_t *)x0;',
    '    x0 = 0;',
    '    return *(uint32_t *)p;',
    '}',
  ].join('\n');

  const resCast = postprocessWasmGeneralC(rawCastDeref, { fileBytes: roBytes, sections });
  assert.match(resCast.text, /static _Alignas\(16\) uint8_t __hex_global_5100_buf\[16\] = \{ 0x0a, 0x00, 0x00, 0x00, 0x14,/);
  assert.doesNotMatch(resCast.text, /#define global_5100 \("\\n"\[0\]\)/);

  const rawSubscript = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'static _Alignas(16) uint64 __hex_global_5100_buf[512] = {0};',
    '#define global_5100 (__hex_global_5100_buf[0])',
    'uint32_t test_typed_ptr_subscript(void)',
    '{',
    '    uint64 x0 = (uintptr_t)&global_5100;',
    '    uint32_t *p = (uint32_t *)x0;',
    '    x0 = 0;',
    '    return p[1];',
    '}',
  ].join('\n');

  const resSub = postprocessWasmGeneralC(rawSubscript, { fileBytes: roBytes, sections });
  assert.match(resSub.text, /static _Alignas\(16\) uint8_t __hex_global_5100_buf\[16\] = \{ 0x0a, 0x00, 0x00, 0x00, 0x14,/);
  assert.doesNotMatch(resSub.text, /#define global_5100 \("\\n"\[0\]\)/);
});
