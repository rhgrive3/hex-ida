import assert from 'node:assert/strict';
import test from 'node:test';

import { wasmDecompileArm64Function } from '../../js/core/hex-engine-bridge.js';
import { liftReexecutableText } from '../../js/decompiler/ida-style.js';

test('ARM64 IR signed comparisons emit signed int32_t cast on unsigned locals (single_if)', () => {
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
    funcName: 'single_if_signed',
  });
  assert.ok(raw && typeof raw.pseudocode === 'string');
  // Signed b.le / > 0 comparison on uint32_t local must preserve signedness via (int32_t)
  assert.match(raw.pseudocode, /\(int32_t\)(?:v\d+|sv_4)\s*>\s*0/);
  const lifted = liftReexecutableText(raw.pseudocode, {});
  assert.ok(lifted && typeof lifted.code === 'string');
  assert.match(lifted.code, /return\s+sv_4;/);
});

test('ARM64 IR non-struct pointer offset does not emit uncompilable ->field_0x on void*/uint64_t', () => {
  // ldr w0, [x0, #8]; ret
  const words = new Uint32Array([0xb9400800, 0xd65f03c0]);
  const raw = wasmDecompileArm64Function({
    words,
    baseAddr: 0x2000n,
    funcName: 'load_u32_offset',
  });
  assert.ok(raw && typeof raw.pseudocode === 'string');
  assert.ok(!raw.pseudocode.includes('->field_0x'), `unexpected untyped ->field_0x:\n${raw.pseudocode}`);
  const hasTypedIndex = /\buint32_t\s*\*\s*a1\b/.test(raw.pseudocode) && /\ba1\[2\]/.test(raw.pseudocode);
  const hasTypedDeref = /\*\(uint32_t\s*\*\)/.test(raw.pseudocode);
  assert.ok(hasTypedIndex || hasTypedDeref, `expected typed uint32_t access:\n${raw.pseudocode}`);
});

test('ARM64 IR self-recursive BL resolves to function name instead of undeclared sub_<addr>', () => {
  // stp x29, x30, [sp, #-16]!; cbz w0, +16; sub w0, w0, #1; bl 0x3000; add w0, w0, #1; ldp x29, x30, [sp], #16; ret
  const words = new Uint32Array([
    0xa9bf7bfd, // stp x29, x30, [sp, #-16]!
    0x34000080, // cbz w0, +16 (to ldp)
    0x51000400, // sub w0, w0, #1
    0x97fffffd, // bl -12 (0x3000)
    0x11000400, // add w0, w0, #1
    0xa8c17bfd, // ldp x29, x30, [sp], #16
    0xd65f03c0, // ret
  ]);
  const raw = wasmDecompileArm64Function({
    words,
    baseAddr: 0x3000n,
    funcName: 'rec_count',
  });
  assert.ok(raw && typeof raw.pseudocode === 'string');
  const bodyStart = raw.pseudocode.indexOf('{');
  assert.ok(bodyStart >= 0, `missing function body:\n${raw.pseudocode}`);
  const body = raw.pseudocode.slice(bodyStart + 1);
  assert.match(body, /\brec_count\s*\(/, `expected actual self-recursive call:\n${raw.pseudocode}`);
  assert.ok(!raw.pseudocode.includes('sub_3000'), `unexpected sub_3000:\n${raw.pseudocode}`);
  // Any synthesized t_<hex> temp referenced in body must be declared
  const tRefs = [...new Set(raw.pseudocode.match(/\bt_[0-9a-f]+\b/g) || [])];
  for (const name of tRefs) {
    assert.match(raw.pseudocode, new RegExp(`\\b(?:uint|int)(?:8|16|32|64)_t\\s+${name};`), `undeclared ${name}:\n${raw.pseudocode}`);
  }
});
