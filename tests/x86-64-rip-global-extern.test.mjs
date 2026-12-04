import test from 'node:test';
import assert from 'node:assert/strict';
import { postprocessWasmGeneralC } from '../js/core/hex-engine-bridge.js';

// The x86-64 C++ emitter declares RIP-relative data as `extern uint64 global_X;` because only
// the code bytes are input: the value is not known there. The bridge reads the value from the
// binary when it can; otherwise the declaration stays extern (no invented zero).
function rawWithExtern(addrHex) {
  return [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    '/* RIP-relative data: defined by the binary image; value not assumed. */',
    `extern uint64 global_${addrHex};`,
    'uint64 sub_401000(void)',
    '{',
    `  return *(uint64 *)((uint64)(uintptr_t)&global_${addrHex});`,
    '}',
  ].join('\n');
}

test('bridge resolves the x86-64 extern global declaration from binary data bytes', () => {
  const data = new Uint8Array([0x88, 0x77, 0x66, 0x55, 0x44, 0x33, 0x22, 0x11]);
  const sections = [{ name: '.data', address: 0x404000n, size: BigInt(data.length), offset: 0, writable: true }];
  const res = postprocessWasmGeneralC(rawWithExtern('404000'), { fileBytes: data, sections, isGeneralOutput: true });
  assert.match(res.text, /^static uint64 global_404000 = 0x1122334455667788ULL;$/m);
  assert.doesNotMatch(res.text, /^extern uint64 global_404000;$/m);
});

test('bridge keeps the x86-64 extern global declaration when no bytes are known', () => {
  const res = postprocessWasmGeneralC(rawWithExtern('404000'), { isGeneralOutput: true });
  assert.match(res.text, /^extern uint64 global_404000;$/m);
  assert.doesNotMatch(res.text, /global_404000 = 0;/);
});

test('bridge infers general output from the x86-64 extern global declaration', () => {
  const data = new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0]);
  const sections = [{ name: '.data', address: 0x404000n, size: BigInt(data.length), offset: 0, writable: true }];
  const res = postprocessWasmGeneralC(rawWithExtern('404000'), { fileBytes: data, sections });
  assert.match(res.text, /^static uint64 global_404000 = 0x1ULL;$/m);
});
