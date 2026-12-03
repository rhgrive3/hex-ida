import assert from 'node:assert/strict';
import test from 'node:test';

import { DECOMPILE_INTERNAL_FIELDS } from '../../js/analysis/query/app-adapter.js';
import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { liftReexecutableText } from '../../js/decompiler/ida-style.js';

test('DECOMPILE_INTERNAL_FIELDS classifies engine, fallbackReason, and nativeWasmUserContext', () => {
  assert.ok(DECOMPILE_INTERNAL_FIELDS.includes('engine'));
  assert.ok(DECOMPILE_INTERNAL_FIELDS.includes('fallbackReason'));
  assert.ok(DECOMPILE_INTERNAL_FIELDS.includes('nativeWasmUserContext'));
});

test('ARM64 IR pipeline promotes non-escaped -O0 stack slots, uses 4-space indent, and emits uint32_t for 32-bit returns', () => {
  // sub sp, sp, #16; str w0, [sp, #12]; ldr w0, [sp, #12]; cmp w0, #0; b.le +16;
  // ldr w0, [sp, #12]; lsl w0, w0, #1; str w0, [sp, #12]; ldr w0, [sp, #12]; add sp, sp, #16; ret
  const words = new Uint32Array([
    0xd10043ff, 0xb9000fe0, 0xb9400fe0, 0x7100001f,
    0x5400008d, 0xb9400fe0, 0x531f7800, 0xb9000fe0,
    0xb9400fe0, 0x910043ff, 0xd65f03c0,
  ]);
  const raw = wasmDecompileArm64Function({
    words,
    baseAddr: 0x1000n,
    funcName: 'single_if_test',
  });
  assert.ok(raw && typeof raw.pseudocode === 'string', 'expected WASM IR output');
  // 32-bit w0 return uses uint32_t (matching ARM64 zero-extension) and 1 parameter (no leaked sp/mem_token)
  assert.match(raw.pseudocode, /^uint32_t single_if_test\(uint64_t a1\)/m);
  // 4-space indentation for level-1 statements so ida-style does not mistake inner `}` for function end
  assert.match(raw.pseudocode, /\n    if \(/);
  // Stack slot promoted (no raw *(a2 - 4) dereference)
  assert.ok(!raw.pseudocode.includes('*(a2'), `leaked sp deref:\n${raw.pseudocode}`);

  const lifted = liftReexecutableText(raw.pseudocode, {});
  assert.ok(lifted && typeof lifted.code === 'string');
  // Every variable referenced in return must be declared (no truncation after `}` of `if`)
  assert.ok(!/\bv11\b/.test(lifted.code), `unrenamed/undeclared variable after if block:\n${lifted.code}`);
  assert.match(lifted.code, /return\s+sv_4;/);
});

test('ARM64 IR pipeline emits typed pointer cast when dereferencing non-pointer uint64_t address', () => {
  // ldr w0, [x0, #8]; ret
  const words = new Uint32Array([0xb9400800, 0xd65f03c0]);
  const raw = wasmDecompileArm64Function({
    words,
    baseAddr: 0x2000n,
    funcName: 'load_u32_field',
  });
  assert.ok(raw && typeof raw.pseudocode === 'string');
  assert.match(raw.pseudocode, /^uint32_t load_u32_field\(uint64_t a1\)/m);
  // Must not emit bare `*(a1 + 8)` without a pointer cast
  assert.ok(!/\*\(a1\b/.test(raw.pseudocode), `uncast uint64_t deref:\n${raw.pseudocode}`);
});
