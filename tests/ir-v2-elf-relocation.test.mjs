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
  assert.match(out.text, /const char \*p0 = "AB"/);
});
