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

test('byte-pointer cast offset inside a nested cast is sized as bytes, not as the outer element', () => {
  const nested = 'uint64_t f(void) { return *(uint64_t*)((uint8_t*)unk_2000 + 0x30); }';
  const out = materializeIrV2UnkGlobals(nested, { fileBytes: makeElf() });
  assert.equal(out.unresolvedUnkCount, 0);
  assert.ok(out.addedLines > 0);
});

test('bare page value outside every mapped section fails closed instead of escaping a copy address', () => {
  const escaped = 'uintptr_t f(void) { if (*(uint64_t*)((uint8_t*)unk_0 + 0x2000)) return 0; return (uintptr_t)unk_0; }';
  const bytes = makeElf();
  const dv = new DataView(bytes.buffer);
  // One read-only PT_LOAD maps the headers (page 0) and the .rodata at 0x2000.
  dv.setBigUint64(32, 0x80n, true);
  dv.setUint16(54, 56, true);
  dv.setUint16(56, 1, true);
  dv.setUint32(0x80, 1, true);
  dv.setUint32(0x84, 4, true);
  dv.setBigUint64(0x80 + 32, 0x500n, true);
  dv.setBigUint64(0x80 + 40, 0x3000n, true);
  const out = materializeIrV2UnkGlobals(escaped, { fileBytes: bytes });
  assert.ok(out.unresolvedUnkCount > 0);
  assert.equal(out.text, escaped);
});

test('GLOB_DAT slot inside the copied range fails closed instead of copying its zero file bytes', () => {
  const bytes = makeElf();
  const dv = new DataView(bytes.buffer);
  // Section 3 holds one R_AARCH64_GLOB_DAT at 0x2008 (symbol 1); sections 4/5 give it a name.
  dv.setUint16(60, 6, true);
  dv.setUint32(0x100 + 3 * 64 + 40, 4, true);
  dv.setBigUint64(0x400, 0x2008n, true);
  dv.setBigUint64(0x408, (1n << 32n) | 1025n, true);
  dv.setBigInt64(0x410, 0n, true);
  const sh4 = 0x100 + 4 * 64;
  dv.setUint32(sh4 + 4, 11, true);
  dv.setBigUint64(sh4 + 24, 0x440n, true);
  dv.setBigUint64(sh4 + 32, 48n, true);
  dv.setUint32(sh4 + 40, 5, true);
  dv.setBigUint64(sh4 + 56, 24n, true);
  const sh5 = 0x100 + 5 * 64;
  dv.setUint32(sh5 + 4, 3, true);
  dv.setBigUint64(sh5 + 24, 0x480n, true);
  dv.setBigUint64(sh5 + 32, 32n, true);
  dv.setUint32(0x458, 1, true);
  bytes.set([...'guard'].map((ch) => ch.charCodeAt(0)), 0x481);
  const got = 'uint64_t f(void) { return *(uint64_t *)*(void **)((uint8_t *)unk_2000 + 0x8); }';
  const out = materializeIrV2UnkGlobals(got, { fileBytes: bytes });
  assert.equal(out.unresolvedRelocations, true);
  assert.equal(out.text, got);
});

function makeGuardGotElf({ symbolName = '__stack_chk_guard', relocType = 1025, addend = 0 } = {}) {
  const bytes = makeElf();
  const dv = new DataView(bytes.buffer);
  // One R_AARCH64 symbol relocation at 0x2008 (symbol 1), named through sections 4/5.
  dv.setUint16(60, 6, true);
  dv.setUint32(0x100 + 3 * 64 + 40, 4, true);
  dv.setBigUint64(0x400, 0x2008n, true);
  dv.setBigUint64(0x408, (1n << 32n) | BigInt(relocType), true);
  dv.setBigInt64(0x410, BigInt(addend), true);
  const sh4 = 0x100 + 4 * 64;
  dv.setUint32(sh4 + 4, 11, true);
  dv.setBigUint64(sh4 + 24, 0x440n, true);
  dv.setBigUint64(sh4 + 32, 48n, true);
  dv.setUint32(sh4 + 40, 5, true);
  dv.setBigUint64(sh4 + 56, 24n, true);
  const sh5 = 0x100 + 5 * 64;
  dv.setUint32(sh5 + 4, 3, true);
  dv.setBigUint64(sh5 + 24, 0x480n, true);
  dv.setBigUint64(sh5 + 32, 32n, true);
  dv.setUint32(0x458, 1, true);
  bytes.set([...symbolName].map((ch) => ch.charCodeAt(0)), 0x481);
  return bytes;
}
const guardGot = 'uint64_t f(void) { void* g = *(void**)((uint8_t*)unk_2000 + 0x8); return *(uint64_t*)g; }';

test('stack-protector GOT slot load names __stack_chk_guard instead of copying the GLOB_DAT page', () => {
  const out = materializeIrV2UnkGlobals(guardGot, { fileBytes: makeGuardGotElf() });
  assert.notEqual(out.unresolvedRelocations, true);
  assert.equal(out.unresolvedUnkCount, 0);
  assert.equal(out.addedLines, 1);
  assert.match(out.text, /^extern unsigned long __stack_chk_guard;\n/);
  assert.match(out.text, /void\* g = \(void\*\)&__stack_chk_guard;/);
  assert.doesNotMatch(out.text, /unk_2000 \+ 0x8/);
});

test('only an addend-0 GLOB_DAT of __stack_chk_guard is rewritten; every other GOT slot stays fail-closed', () => {
  for (const options of [
    { symbolName: 'guard' },
    { symbolName: '__stack_chk_guard', addend: 8 },
    { symbolName: '__stack_chk_guard', relocType: 1026 },
  ]) {
    const out = materializeIrV2UnkGlobals(guardGot, { fileBytes: makeGuardGotElf(options) });
    assert.equal(out.unresolvedRelocations, true, JSON.stringify(options));
    assert.equal(out.text, guardGot);
  }
  // A different slot of the same page is not the guard slot.
  const other = 'uint64_t f(void) { void* g = *(void**)((uint8_t*)unk_2000 + 0x10); return *(uint64_t*)g; }';
  const out = materializeIrV2UnkGlobals(other, { fileBytes: makeGuardGotElf() });
  assert.doesNotMatch(out.text, /__stack_chk_guard/);
});
