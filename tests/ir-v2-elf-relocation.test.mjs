import test from 'node:test';
import assert from 'node:assert/strict';
import { materializeIrV2UnkGlobals } from '../js/core/hex-engine-bridge.js';

function makeElf(stringSection = false) {
  const bytes = new Uint8Array(0x500);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  const dv = new DataView(bytes.buffer);
  dv.setBigUint64(40, 0x100n, true);
  dv.setUint16(58, 64, true);
  dv.setUint16(60, 4, true);
  function section(i, type, flags, addr, offset, size, entsize = 0) {
    const p = 0x100 + i * 64;
    dv.setUint32(p + 4, type, true);
    dv.setBigUint64(p + 8, BigInt(flags), true);
    dv.setBigUint64(p + 16, BigInt(addr), true);
    dv.setBigUint64(p + 24, BigInt(offset), true);
    dv.setBigUint64(p + 32, BigInt(size), true);
    dv.setBigUint64(p + 56, BigInt(entsize), true);
  }
  section(1, 1, 3, 0x1000, 0x300, 64);
  section(2, 1, stringSection ? 0x22 : 2, 0x2000, 0x380, 64, stringSection ? 1 : 0);
  section(3, 4, 0, 0, 0x400, 24, 24);
  if (stringSection) bytes.set([65, 66, 0], 0x380);
  else dv.setBigUint64(0x380, 256n, true);
  dv.setBigUint64(0x400, 0x1000n, true);
  dv.setBigUint64(0x408, 1027n, true);
  dv.setBigInt64(0x410, 0x2000n, true);
  return bytes;
}
const pointerOnly = 'uintptr_t f(void) { return *(uintptr_t *)unk_1000; }';
const pointerAndData = 'uintptr_t f(void) { return *(uintptr_t *)unk_1000 + *(uint64_t *)unk_2000; }';

test('RELATIVE relocation to ordinary read-only data uses the original backing group, not a string', () => {
  const out = materializeIrV2UnkGlobals(pointerAndData, { fileBytes: makeElf() });
  assert.ok(out.addedLines > 0);
  assert.match(out.text, /uintptr_t p0 = \(uintptr_t\)\(unk_2000 \+ 0\)/);
  assert.doesNotMatch(out.text, /const char \*p0/);
});

test('RELATIVE relocation to unbacked ordinary read-only data fails closed', () => {
  const out = materializeIrV2UnkGlobals(pointerOnly, { fileBytes: makeElf() });
  assert.equal(out.unresolvedRelocations, true);
  assert.equal(out.addedLines, 0);
  assert.equal(out.text, pointerOnly);
});

test('RELATIVE relocation with explicit one-byte SHF_STRINGS evidence can use a literal', () => {
  const out = materializeIrV2UnkGlobals(pointerOnly, { fileBytes: makeElf(true) });
  assert.ok(out.addedLines > 0);
  assert.match(out.text, /static const char __hex_reloc_str_2000\[\] = "AB";/);
  assert.match(out.text, /const char \*p0 = &__hex_reloc_str_2000\[0\];/);
});

test('RELATIVE relocation to a string crossing the backing end extends that same object', () => {
  const bytes = makeElf(true);
  const dv = new DataView(bytes.buffer);
  dv.setBigUint64(0x100 + 2 * 64 + 32, 96n, true);
  bytes.fill(65, 0x380 + 48, 0x380 + 80);
  bytes[0x380 + 80] = 0;
  dv.setBigInt64(0x410, 0x2030n, true);
  const out = materializeIrV2UnkGlobals(pointerAndData, { fileBytes: bytes });
  assert.ok(out.addedLines > 0);
  assert.match(out.text, /unk_2000\[81\]/);
  assert.match(out.text, /uintptr_t p0 = \(uintptr_t\)\(unk_2000 \+ 48\)/);
  assert.doesNotMatch(out.text, /const char \*p0/);
});

test('unreferenced relocation does not reject a proven fixed scalar load', () => {
  const bytes = makeElf();
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0x300, 42, true);
  dv.setBigUint64(0x400, 0x1008n, true);
  const scalar = 'uint32_t f(void) { return *(uint32_t *)unk_1000; }';
  const out = materializeIrV2UnkGlobals(scalar, { fileBytes: bytes });
  assert.ok(out.addedLines > 0);
  assert.notEqual(out.unresolvedRelocations, true);
  assert.match(out.text, /0x2a, 0x00, 0x00, 0x00/);
  // With a pointer-sized or escaping access, the unknown range is not proven.
  assert.equal(materializeIrV2UnkGlobals(
    'uintptr_t f(void) { return (uintptr_t)unk_1000; }',
    { fileBytes: bytes }).unresolvedRelocations, true);
});

function makeGotElf(symType) {
  const bytes = new Uint8Array(0x600);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
  const dv = new DataView(bytes.buffer);
  dv.setBigUint64(40, 0x100n, true);
  dv.setUint16(58, 64, true);
  dv.setUint16(60, 6, true);
  function section(i, type, flags, addr, offset, size, entsize = 0, link = 0) {
    const p = 0x100 + i * 64;
    dv.setUint32(p + 4, type, true);
    dv.setBigUint64(p + 8, BigInt(flags), true);
    dv.setBigUint64(p + 16, BigInt(addr), true);
    dv.setBigUint64(p + 24, BigInt(offset), true);
    dv.setBigUint64(p + 32, BigInt(size), true);
    dv.setUint32(p + 40, link, true);
    dv.setBigUint64(p + 56, BigInt(entsize), true);
  }
  section(1, 1, 3, 0x1f000, 0x300, 0x10);
  section(3, 4, 2, 0, 0x400, 24, 24, 4);
  section(4, 11, 2, 0, 0x440, 48, 24, 5);
  section(5, 3, 2, 0, 0x480, 32);
  dv.setBigUint64(0x400, 0x1f008n, true);
  dv.setBigUint64(0x408, (1n << 32n) | 1025n, true);
  dv.setUint32(0x458, 1, true);
  bytes[0x45c] = 0x10 | symType;
  bytes.set([...'__stack_chk_guard'].map((ch) => ch.charCodeAt(0)), 0x481);
  return bytes;
}
const gotLoad = 'extern unsigned char unk_1F000[];\nuint64_t f(void) { return *(uint64_t *)*(void**)((uint8_t*)unk_1F000 + 0x8); }';

test('GLOB_DAT slot of a data object reads the object address through an asm-labelled extern', () => {
  const out = materializeIrV2UnkGlobals(gotLoad, { fileBytes: makeGotElf(1) });
  assert.equal(out.unresolvedUnkCount, 0);
  assert.equal(out.addedLines, 1);
  assert.match(out.text, /^extern unsigned char __hex_got___stack_chk_guard\[\] __asm__\("__stack_chk_guard"\);$/m);
  assert.match(out.text, /return \*\(uint64_t \*\)\(\(void \*\)__hex_got___stack_chk_guard\);/);
});

test('GLOB_DAT slot of a non-object symbol is not rewritten to a symbol address', () => {
  const out = materializeIrV2UnkGlobals(gotLoad, { fileBytes: makeGotElf(2) });
  assert.doesNotMatch(out.text, /__hex_got_/);
  assert.match(out.text, /\(uint8_t\*\)unk_1F000 \+ 0x8\)/);
});

test('byte-pointer cast offset inside a nested cast is sized as bytes, not as the outer element', () => {
  const nested = 'uint64_t f(void) { return *(uint64_t*)((uint8_t*)unk_2000 + 0x30); }';
  const out = materializeIrV2UnkGlobals(nested, { fileBytes: makeElf() });
  assert.equal(out.unresolvedUnkCount, 0);
  assert.ok(out.addedLines > 0);
});
