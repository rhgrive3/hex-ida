import test from 'node:test';
import assert from 'node:assert/strict';
import { materializeIrV2UnkGlobals, wasmDecompileX86_64Function } from '../js/core/hex-engine-bridge.js';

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

test('REG-X86-EDIT: RIP slot evidence follows in-place edits without indexing unrelated functions', t => {
  const image = makeGuardGotElf({ symbolName:'externData', relocType:1, addend:8n });
  // Include an unaligned view and a separate, unused static symbol table.
  const fileBytes = new Uint8Array(image.length + 65).subarray(1);
  fileBytes.set(image);
  const dv = new DataView(fileBytes.buffer, fileBytes.byteOffset);
  dv.setUint16(18, 62, true);
  dv.setUint16(60, 7, true);
  const sh = 0x100 + 6 * 64;
  dv.setUint32(sh + 4, 2, true);
  dv.setBigUint64(sh + 24, 0x500n, true);
  dv.setBigUint64(sh + 32, 48n, true);
  dv.setUint32(sh + 40, 5, true);
  dv.setBigUint64(sh + 56, 24n, true);
  fileBytes[0x51c] = 0x12; // STB_GLOBAL | STT_FUNC
  dv.setBigUint64(0x520, 0x3000n, true);
  dv.setBigUint64(0x528, 16n, true);
  const original = DataView.prototype.getBigUint64;
  let unrelated = 0;
  t.mock.method(DataView.prototype, 'getBigUint64', function(offset, le) {
    if (this.buffer === fileBytes.buffer && this.byteOffset + offset === 0x521) ++unrelated;
    return original.call(this, offset, le);
  });
  const bytes = Uint8Array.of(0x48, 0x8b, 0x05, 1, 0x10, 0, 0, 0xc3);
  const load = () => wasmDecompileX86_64Function({
    bytes, baseAddr:0x1000n, fileBytes, abiId:0, funcName:'load64',
  }).pseudocode;
  assert.match(load(), /&externData \+ 0x8ULL/);
  dv.setBigInt64(0x410, -8n, true);
  assert.match(load(), /&externData - 0x8ULL/);
  fileBytes[0x481] = 'E'.charCodeAt(0);
  assert.match(load(), /&ExternData - 0x8ULL/);
  dv.setUint32(0x408, 6, true);
  assert.match(load(), /got_2008 = \(void \*\)&ExternData;/);
  dv.setBigUint64(0x400, 0x2010n, true);
  assert.doesNotMatch(load(), /ExternData/);
  dv.setBigUint64(0x400, 0x2008n, true);
  dv.setUint32(0x408, 257, true);
  dv.setUint16(18, 183, true);
  assert.doesNotMatch(load(), /ExternData/);
  assert.equal(unrelated, 0);
});

test('#10308: x86-64 RIP loads preserve ELF relocation semantics alongside the ARM64 guard reader', () => {
  // MOV RAX,[RIP+0x1001] at 0x1000 reads 0x2008, then RET.
  const bytes = Uint8Array.of(0x48, 0x8b, 0x05, 0x01, 0x10, 0x00, 0x00, 0xc3);
  const load = (relocType, addend = 0n) => {
    const fileBytes = makeGuardGotElf({ symbolName: 'externData', relocType, addend });
    const dv = new DataView(fileBytes.buffer);
    dv.setUint16(18, 62, true); // EM_X86_64
    if (relocType === 8) dv.setBigUint64(0x408, 8n, true); // R_X86_64_RELATIVE, no symbol
    return wasmDecompileX86_64Function({ bytes, baseAddr: 0x1000n, fileBytes, abiId: 0, funcName: 'load64' }).pseudocode;
  };
  for (const type of [1, 6, 7]) {
    assert.match(load(type), /static void \*const got_2008 = \(void \*\)&externData;/);
  }
  assert.match(load(1, 8n), /got_2008 = \(void \*\)\(\(uintptr_t\)&externData \+ 0x8ULL\);/);
  assert.match(load(1, -8n), /&externData - 0x8ULL\);/);
  assert.match(load(1, -(1n << 63n)), /&externData - 0x8000000000000000ULL\);/);
  for (const type of [6, 7]) assert.match(load(type, 8n), /got_2008 = \(void \*\)&externData;/);
  assert.match(load(8), /extern uint64 global_2008;/);
  assert.doesNotMatch(load(1025), /externData/, 'R_AARCH64_GLOB_DAT is not an x86-64 slot');
});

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

// REG-TYPED-GUARD-GOT: the printer can load a pointer to a 64-bit word,
// then either keep that pointer or read the canary immediately.
function typedGuardImage(options) {
  const bytes = makeGuardGotElf(options);
  const dv = new DataView(bytes.buffer);
  dv.setUint16(16, 3, true); // ET_DYN, EM_AARCH64
  dv.setUint16(18, 183, true);
  dv.setBigUint64(32, 0x80n, true);
  dv.setUint16(54, 56, true);
  dv.setUint16(56, 1, true);
  dv.setUint32(0x80, 1, true);
  dv.setUint32(0x84, 6, true);
  dv.setBigUint64(0x88, 0x380n, true);
  dv.setBigUint64(0x90, 0x2000n, true);
  dv.setBigUint64(0xa0, 64n, true);
  dv.setBigUint64(0xa8, 64n, true);
  dv.setBigUint64(0x100 + 2 * 64 + 8, 3n, true);
  dv.setBigUint64(0x100 + 3 * 64 + 8, 2n, true);
  bytes[0x45c] = 0x11; // undefined global object
  return bytes;
}

const typedSlot = '*(uint64_t**)((uint8_t*)unk_2000 + 0x8)';
const typedBody = [
  'void f(void) {',
  '    uint64_t* g;',
  '    uint64_t saved;',
  '    g = ' + typedSlot + ';',
  '    saved = *g;',
  '    work();',
  '    if (saved != *' + typedSlot + ') {',
  '        __stack_chk_fail();',
  '    }',
  '}',
].join('\n');

test('REG-TYPED-GUARD-GOT preserves the live pointer, scalar comparison and failure call', () => {
  const out = materializeIrV2UnkGlobals(typedBody, { fileBytes: typedGuardImage() });
  assert.equal(out.unresolvedUnkCount, 0);
  assert.equal(out.addedLines, 1);
  assert.equal(out.text, 'extern unsigned long __stack_chk_guard;\n' +
    typedBody.replace(typedSlot, '&__stack_chk_guard').replace('*' + typedSlot, '__stack_chk_guard'));
});

test('R2-2 / R2-4: stack-guard cleanup finds top-level externs after helpers and macros', () => {
  const decl = 'extern unsigned char unk_2000[];';
  for (const prefix of ['#ifndef HEX_A64_Q_COPY\n#define HEX_A64_Q_COPY\n' +
    'static inline unsigned __int128 __hex_a64_load_q(const void* p) {\n' +
    '    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;\n}\n#endif',
    '#define LBRACE \\\n  {', '/*\nextern unsigned char unk_DEAD[]; // \\\n*/']) {
    const text = prefix + '\n/* page */ ' + decl + '\n' + typedBody;
    const out = materializeIrV2UnkGlobals(text, {fileBytes:typedGuardImage()});
    assert.ok(out.text.includes(prefix), prefix);
    assert.doesNotMatch(out.text, /\/\* page \*\//);
    assert.match(out.text, /g = &__stack_chk_guard;/);
    assert.equal(out.addedLines, 0);
  }
});

test('REG-TYPED-GUARD-GOT requires one proven imported object and an actual read', () => {
  const duplicate = typedGuardImage();
  const dv = new DataView(duplicate.buffer);
  dv.setBigUint64(0x100 + 3 * 64 + 32, 48n, true);
  duplicate.copyWithin(0x418, 0x400, 0x418);
  const local = typedGuardImage();
  local[0x45e] = 2;
  const foreign = typedGuardImage();
  foreign[18] = 62;
  const edited = typedGuardImage();
  assert.equal(materializeIrV2UnkGlobals(typedBody, { fileBytes: edited }).addedLines, 1);
  edited[0x481] = 65;
  for (const fileBytes of [duplicate, local, foreign, edited, typedGuardImage({ symbolName: 'guard' }),
    typedGuardImage({ addend: 8 }), typedGuardImage({ relocType: 1026 }), typedGuardImage({ relocType: 999 })]) {
    const out = materializeIrV2UnkGlobals(typedBody, { fileBytes });
    assert.equal(out.text, typedBody);
    assert.ok(out.unresolvedRelocations || out.unresolvedUnkCount);
  }
  for (const text of [typedSlot + ' = g;', 'p = &' + typedSlot + ';', 'p = ' + typedSlot.replace('0x8', '0x10') + ';',
    'p = ' + typedSlot.replace('uint64_t', 'uint32_t') + ';', '/* g = ' + typedSlot + '; */',
    'const char *s = "g = ' + typedSlot + ';";']) {
    const out = materializeIrV2UnkGlobals(text, { fileBytes: typedGuardImage() });
    assert.doesNotMatch(out.text, /__stack_chk_guard/);
  }
});

test('REG-TYPED-GUARD-GOT keeps external engine helpers unresolved', () => {
  const text = 'extern uint64_t __hex_entry_register(uint32_t);\n' +
    typedBody.replace('work();', 'saved += __hex_entry_register(29);');
  const out = materializeIrV2UnkGlobals(text, { fileBytes: typedGuardImage() });
  assert.equal(out.text, text);
  assert.ok(out.unresolvedRelocations || out.unresolvedUnkCount);
});

// REG-ELF-BSS-SEPARATE-SLOT: the GOT page starts below the writable
// mapping. The next page begins with a relocated word before the array.
function guardAndArray() {
  const bytes = new Uint8Array(0x1050);
  bytes.set(typedGuardImage());
  const d = new DataView(bytes.buffer);
  const u16 = (offset, n) => d.setUint16(offset, n, true);
  const u32 = (offset, n) => d.setUint32(offset, n, true);
  const u64 = (offset, n) => d.setBigUint64(offset, BigInt(n), true);
  bytes[6] = 1;
  u32(20, 1);
  u16(52, 64);
  u16(56, 2);
  u16(60, 8);
  u16(62, 5);
  u64(0x88, 0xfe8);
  u64(0x90, 0x1ffe8);
  u64(0xa0, 0x68);
  u64(0xa8, 0x478);
  u32(0xb8, 1);
  u32(0xbc, 5);
  u64(0xd8, 0x500);
  u64(0xe0, 0x500);
  const section = (index, type, flags, addr, offset, size, link = 0, stride = 0) => {
    const start = 0x100 + index * 64;
    u32(start + 4, type);
    u64(start + 8, flags);
    u64(start + 16, addr);
    u64(start + 24, offset);
    u64(start + 32, size);
    u32(start + 40, link);
    u64(start + 56, stride);
  };
  section(1, 1, 6, 0x300, 0x300, 32);
  section(2, 1, 3, 0x1ffe8, 0xfe8, 8);
  section(3, 4, 2, 0x400, 0x400, 48, 4, 24);
  section(4, 11, 2, 0x440, 0x440, 48, 5, 24);
  section(5, 3, 2, 0x480, 0x480, 32);
  section(6, 8, 3, 0x20050, 0x1050, 0x410);
  section(7, 2, 0, 0, 0x500, 48, 5, 24);
  u64(0x400, 0x1ffe8);
  u64(0x418, 0x20008);
  u64(0x420, 1027);
  u64(0x428, 0x20008);
  bytes.set(new TextEncoder().encode('scratch'), 0x498);
  u32(0x518, 24);
  bytes[0x51c] = 1;
  u16(0x51e, 6);
  u64(0x520, 0x20060);
  u64(0x528, 1024);
  const words = Uint32Array.of(0xf00000ea, 0xf947f54a, 0xf9400142, 0x90000108,
    0x91018109, 0xb820d922, 0x91018100, 0xd65f03c0);
  bytes.set(new Uint8Array(words.buffer), 0x300);
  return { bytes, words };
}

test('REG-ELF-BSS-SEPARATE-SLOT binds an output array independently of a guard load', async () => {
  const { wasmDecompileArm64Function } = await import('../js/core/hex-engine-bridge.js');
  const { bytes, words } = dynamicGuardImage();
  const run = fileBytes => wasmDecompileArm64Function({
    words, baseAddr:0x300n, funcName:'write_word', fileBytes, autoWasm:true, engineOnly:true,
  });
  const result = run(bytes);
  assert.equal(result?.emitterId, 1);
  assert.match(result.pseudocode, /v\d+ = __stack_chk_guard;/);
  assert.match(result.pseudocode, /__hex_live_20060\[\] __asm__\("unk_20060"\)/);
  assert.match(result.pseudocode, /\.comm unk_20060,1024,32/);
  assert.doesNotMatch(result.pseudocode, /unk_20000|unk_1F000 \+|static .*unk_20060/);
  assert.equal(run(bytes).pseudocode, result.pseudocode);
  for (const [offset, reason] of [[0x300, 'caller'], [0x410, 'guard addend'], [0x51c, 'symbol binding']]) {
    const invalid = bytes.slice();
    invalid[offset] ^= 1;
    assert.equal(run(invalid), null, reason);
  }
});

test('REG-ELF-BSS-COMMON only supplies a standalone default for an output array', () => {
  const {bytes} = guardAndArray();
  const store = '    *(uint32_t*)((uint64_t)unk_20060 + ((uint64_t)(int32_t)i << 2)) = v;';
  const body = ['void* f(int i, int v)', '{', store, '    return (void*)(uint64_t)unk_20060;', '}'].join('\n');
  const emit = (text, fileBytes = bytes) => materializeIrV2UnkGlobals(text, {fileBytes, linkedImageStorage:true, autoWasm:true}).text;
  assert.match(emit(body), /#ifndef HEX_EXTERNAL_BSS[^\n]*\n__asm__\("\.comm unk_20060,1024,32"\)/);
  for (const other of ['v = *(uint32_t*)unk_20060;', 'leak(unk_20060);', 'v = 3;', store.replace('<< 2', '<< 1'),
    store.replace('= v;', '+= v;'), store.replace('= v;', '= *unk_20060;')]) {
    assert.doesNotMatch(emit(body.replace(store, other)), /\.comm /, other);
  }
  const alias = bytes.slice();
  alias[0x51c] = 17;
  assert.doesNotMatch(emit(body, alias), /\.comm /);
});

test('REG-ELF-GOT-LVALUE keeps slot addresses, stores, comments and external helpers intact', () => {
  const slot = '*(void**)((uint8_t*)unk_2000 + 0x8)';
  for (const text of [slot + ' = value;', 'p = &' + slot + ';', '/* p = ' + slot + '; */',
    'char *s = "p = ' + slot + ';";', 'extern void __hex_unknown(void);\np = ' + slot + ';']) {
    const result = materializeIrV2UnkGlobals(text, {fileBytes:typedGuardImage()});
    assert.equal(result.text, text);
    assert.ok(result.unresolvedRelocations || result.unresolvedUnkCount);
  }
});

// REG-ELF-GOT-LOADER: the loader follows PT_DYNAMIC even if the section
// table points at an intact copy of the old guard relocation.
function dynamicGuardImage() {
  const { bytes, words } = guardAndArray();
  const d = new DataView(bytes.buffer);
  const set = (p, value) => d.setBigUint64(p, BigInt(value), true);
  const str = (at, value) => bytes.set(new TextEncoder().encode(value + '\0'), at);
  bytes.copyWithin(0x900, 0x80, 0xf0);
  set(32, 0x900);
  d.setUint16(56, 3, true);
  set(0x958, 0x900);
  set(0x960, 0x900);
  d.setUint32(0x970, 2, true);
  set(0x978, 0x600);
  set(0x980, 0x600);
  set(0x990, 0xc0);
  set(0x998, 0xc0);
  set(0x260, 96);
  str(0x4a0, 'ld-linux-aarch64.so.1');
  str(0x4c0, 'GLIBC_2.17');
  const tags = [[1,32], [5,0x480], [6,0x440], [7,0x400], [8,48], [9,24], [10,96], [11,24],
    [0x6ffffff0,0x740], [0x6ffffffe,0x700], [0x6fffffff,1]];
  tags.forEach(([tag,value], i) => { set(0x600 + i * 16, tag); set(0x608 + i * 16, value); });
  d.setUint16(0x700, 1, true);
  d.setUint16(0x702, 1, true);
  d.setUint32(0x704, 32, true);
  d.setUint32(0x708, 16, true);
  d.setUint32(0x710, 0x06969197, true);
  d.setUint16(0x716, 2, true);
  d.setUint32(0x718, 64, true);
  d.setUint16(0x742, 2, true);
  return { bytes, words };
}

test('REG-ELF-GOT-LOADER requires the same relocation, dynamic symbol, name and provider', () => {
  const {bytes} = dynamicGuardImage();
  for (const body of [typedBody, guardGot]) {
    const text = body.replaceAll('unk_2000 + 0x8', 'unk_1F000 + 0xFE8');
    const emit = fileBytes => materializeIrV2UnkGlobals(text, { fileBytes, autoWasm:true });
    assert.match(emit(bytes).text, /extern unsigned long __stack_chk_guard;/);
    for (const [at, value] of [[0x638,0x800], [0x628,0x800], [0x618,0x800], [0x742,3],
      [0x4a0,0x41], [0x4c0,0x41], [0x418,0x1ffe5], [0x418,0x1ffec]]) {
      const edited = bytes.slice();
      edited.copyWithin(0x800, 0x400, 0x430);
      new DataView(edited.buffer).setBigUint64(at, BigInt(value), true);
      const out = emit(edited);
      assert.equal(out.text, text, at.toString(16));
      assert.ok(out.unresolvedUnkCount || out.unresolvedRelocations);
    }
  }
});

test('REG-ELF-GOT-LOADER linked requests require loader evidence and an available verifier', () => {
  const options = { fileBytes:typedGuardImage(), linkedImageStorage:true, autoWasm:true };
  const out = materializeIrV2UnkGlobals(typedBody, options);
  assert.equal(out.text, typedBody);
  assert.ok(out.unresolvedRelocations || out.unresolvedUnkCount);
  assert.throws(() => materializeIrV2UnkGlobals(typedBody, {...options, _engine:'js'}),
    { code:'AUTO_WASM_REQUIRED', domain:'ida_unk_extents' });
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => materializeIrV2UnkGlobals(typedBody, {...options, signal:controller.signal}),
    { name:'AbortError' });
});

test('REG-ELF-GOT-LOADER validates PT_LOAD alignment and rejects static executables', () => {
  const text = typedBody.replaceAll('unk_2000 + 0x8', 'unk_1F000 + 0xFE8');
  for (const alignment of [3n, 0x2000n]) {
    const { bytes } = dynamicGuardImage();
    new DataView(bytes.buffer).setBigUint64(0x930, alignment, true);
    assert.equal(materializeIrV2UnkGlobals(text, { fileBytes:bytes, linkedImageStorage:true }).text, text);
  }
  const fileBytes = typedGuardImage();
  new DataView(fileBytes.buffer).setUint16(16, 2, true);
  assert.equal(materializeIrV2UnkGlobals(typedBody, {fileBytes}).text, typedBody);
});

test('REG-ELF-BSS-COMMON TU keeps a live import and drops only its standalone default', async () => {
  const { buildCTranslationUnit } = await import('../js/analysis/query/translation-unit.js');
  const {bytes} = guardAndArray();
  const body = ['#include <stdint.h>', 'void* f(int32_t i, uint32_t v)', '{',
    '    *(uint32_t*)((uint64_t)unk_20060 + ((uint64_t)(int32_t)i << 2)) = v;',
    '    return (void*)(uint64_t)unk_20060;', '}'].join('\n');
  const {text} = materializeIrV2UnkGlobals(body, {fileBytes:bytes, linkedImageStorage:true, autoWasm:true});
  assert.match(text, /\.comm unk_20060,1024,32/);
  const pack = pseudocode => buildCTranslationUnit([{name:'f', pseudocode}], {fileBytes:bytes});
  const tu = pack(text);
  assert.equal(tu.functions[0].syntaxOnly, false);
  assert.match(tu.source, /__hex_live_20060\[\] __asm__\("unk_20060"\)/);
  assert.doesNotMatch(tu.source, /\.comm |HEX_EXTERNAL_BSS|unk_20060\(__HEX_ANY_ARGS/);
  assert.ok(tu.unresolved.some(row => row.reason === 'requires-live-image-storage'));
  const guarded = pack(text.replace('void* f(', 'extern unsigned long __stack_chk_guard;\nvoid* f(')
    .replace('    *(uint32_t*)', '    v += __stack_chk_guard;\n    *(uint32_t*)'));
  assert.equal(guarded.functions[0].syntaxOnly, false);
  assert.match(guarded.source, /extern unsigned long __stack_chk_guard;/);
  assert.doesNotMatch(guarded.source, /\.comm /);
  for (const changed of [text.replace('.comm unk_20060', '.comm unk_20061'),
    text.replace('1024,32', '1024,64'), text.replace('#endif', 'other();\n#endif')]) {
    assert.equal(pack(changed).functions[0].syntaxOnly, true);
  }
});

test('REG-TYPED-GUARD-GOT TU retains the guard and removes only dead page declarations', async () => {
  const { buildCTranslationUnit } = await import('../js/analysis/query/translation-unit.js');
  const {bytes} = dynamicGuardImage();
  const decl = 'extern unsigned char unk_1F000[];';
  const body = ['#include <stdint.h>', decl, 'uint64_t f(void)', '{', '    uint64_t v;',
    '    v = **(uint64_t**)((uint8_t*)unk_1F000 + 0xFE8);', '    return v;', '}'].join('\n');
  const emit = source => materializeIrV2UnkGlobals(source, {fileBytes:bytes, linkedImageStorage:true});
  const {text, addedLines} = emit(body);
  assert.equal(text.includes(decl), false);
  assert.equal(addedLines, 0);
  const tu = buildCTranslationUnit([{name:'f', pseudocode:text}], {fileBytes:bytes});
  assert.equal(tu.functions[0].syntaxOnly, false);
  assert.match(tu.source, /extern unsigned long __stack_chk_guard;/);
  assert.match(tu.source, /v = __stack_chk_guard;/);
  assert.ok(emit(body.replace('return v;', 'return v + unk_1F000[0];')).text.includes(decl));
});

test('REG-ELF-GOT-LOADER display resolves names from the current typed guard text', async t => {
  const { getHexEngineExports, resetHexEngineForTest } = await import('../js/core/hex-engine-wasm.js');
  const { wasmDecompileArm64Function, HEX_EMIT_FLAG_FOLD_GLOBALS } = await import('../js/core/hex-engine-bridge.js');
  t.after(resetHexEngineForTest);
  resetHexEngineForTest();
  const Native = WebAssembly.Instance;
  try {
    // Keep the native packed plan but leave the ADRP load unfolded. The
    // verifier uses scratch before name discovery, even on a rejection.
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return { exports:{ ...ex,
        hex_engine_decompile_arm64_elf_display(...args) {
          args[5] &= ~HEX_EMIT_FLAG_FOLD_GLOBALS;
          return ex.hex_engine_decompile_arm64_elf_display(...args);
        },
      } };
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance = Native; }
  const {bytes, words} = dynamicGuardImage();
  const seen = [];
  const run = fileBytes => wasmDecompileArm64Function({
    words, baseAddr:0x300n, funcName:'write_word', fileBytes, autoWasm:true, engineOnly:true,
    globalDataDisplay:true, symbolFor(addr) {
      seen.push(addr);
      return addr === 0x20000n || addr === 0x20060n ? 'sample_data' : null;
    },
  });
  const valid = run(bytes);
  assert.match(valid.pseudocode, /__stack_chk_guard/);
  assert.match(valid.pseudocode, /sample_data/);
  assert.ok(!seen.includes(0x1f000n));
  const rejected = run(guardAndArray().bytes);
  assert.doesNotMatch(rejected.pseudocode, /__stack_chk_guard/);
  assert.match(rejected.pseudocode, /sample_data/);
  assert.ok(seen.includes(0x1f000n));
});

test('REG-ELF-BSS-SEPARATE-SLOT a constant prefix cannot bound a bare shifted register', () => {
  const {bytes} = dynamicGuardImage();
  for (const index of ['a1', '(int32_t)a1']) {
    const body = '*(uint32_t*)((uint64_t)unk_20000 + 96 + ((uint64_t)' + index + ' << 2)) = v;';
    for (const options of [{autoWasm:true}, {_engine:'js'}]) {
      const out = materializeIrV2UnkGlobals(body, {fileBytes:bytes, linkedImageStorage:true, ...options});
      assert.equal(out.text, body);
      assert.equal(out.unresolvedUnkCount, 1);
    }
  }
});

test('REG-ELF-FOLDED-GUARD binds only complete reads of the exact loader slot', () => {
  const {bytes} = dynamicGuardImage();
  const slot = '*(uint64_t**)unk_1FFE8';
  const body = 'extern unsigned char unk_1FFE8[];\n' + typedBody.replaceAll(typedSlot, slot);
  const emit = (text, fileBytes = bytes) => materializeIrV2UnkGlobals(text, {fileBytes, linkedImageStorage:true, autoWasm:true});
  assert.equal(emit(body).text, 'extern unsigned long __stack_chk_guard;\n' +
    typedBody.replace(typedSlot, '&__stack_chk_guard').replace('*' + typedSlot, '__stack_chk_guard'));
  assert.match(emit('saved = *' + slot + ';').text, /saved = __stack_chk_guard;/);
  for (const input of ['p = &' + slot + ';', slot + ' = g;', '*' + slot + ' = 0;',
    'p = ' + slot.replace('FFE8','FFE0') + ';', '/* p = ' + slot + '; */',
    'extern uint64_t __hex_entry_register(uint32_t);\n' + body,
    body.replace('work();', slot + ' = g;')]) {
    assert.doesNotMatch(emit(input).text, /__stack_chk_guard/);
  }
  for (const [offset, value] of [[0x408,1026], [0x410,8], [0x638,0x800], [0x418,0x1ffe9]]) {
    const bad = bytes.slice();
    new DataView(bad.buffer).setUint32(offset, value, true);
    assert.doesNotMatch(emit(body, bad).text, /__stack_chk_guard/);
  }
  const duplicate = bytes.slice();
  duplicate.copyWithin(0x418, 0x400, 0x418);
  assert.doesNotMatch(emit(body, duplicate).text, /__stack_chk_guard/);
});

test('REG-ELF-GUARD-ESCAPE leaves ambiguous guard aliases intact', () => {
  const {bytes} = dynamicGuardImage();
  const rewritten = [];
  for (const read of ['*(uint64_t**)unk_1FFE8', '*(uint64_t**)((uint8_t*)unk_1F000 + 4072)']) {
    const body = typedBody.replaceAll(typedSlot, read);
    for (const escape of [
      'p = ((uint8_t*)unk_1f000) + 0xfe8;', 'p = ((uint64_t)unk_1F000) + 0xfe8;',
      'p = unk_1f000 + 4072UL;', 'p = &unk_1f000[4072];', 'p = 4072 + (uint64_t)unk_1f000;',
      'p = unk_20000 - 24;', 'p = unk_1f000 + 0x800 + 2024;', 'v = unk_1f000; p = v + 4072;',
      'v = unk_1f000 + 0xfe0;\n    p = v + 8;', 'p = unk_18000 + 0x7000 + 4072;',
      'p = unk_1f000 + 4073;', 'p = unk_0000000000001ffe8;',
    ]) {
      const out = materializeIrV2UnkGlobals(body.replace('work();', escape),
        {fileBytes:bytes, linkedImageStorage:true, autoWasm:true});
      if (out.text.includes('__stack_chk_guard')) rewritten.push({read,escape});
    }
  }
  assert.deepEqual(rewritten, []);
});

test('REG-ELF-GUARD-ALIAS a surviving page-offset use prevents partial GOT replacement', () => {
  const {bytes} = dynamicGuardImage();
  const slot = '*(uint64_t**)unk_1FFE8';
  const emit = text => materializeIrV2UnkGlobals(text, {fileBytes:bytes, linkedImageStorage:true, autoWasm:true});
  for (const read of [slot, '*(uint64_t**)((uint8_t*)unk_1F000 + 4072)']) {
    const body = typedBody.replaceAll(typedSlot, read);
    for (const escape of ['p = unk_1f000 + 0xfe8;', '*(uint64_t**)((uint8_t*)unk_1F000 + 4072) = g;']) {
      assert.doesNotMatch(emit(body.replace('work();', escape)).text, /__stack_chk_guard/);
    }
    assert.match(emit(body.replace('work();', 'p = unk_1f000 + 0xfe0;')).text, /__stack_chk_guard/);
  }
});

// REG-ELF-GUARD-GLOBALS. Clang -O2 -fstack-protector-all PIE emits
// unrelated addresses alongside the guard. Keep both the reads and stores.
for (const [label, statements] of Object.entries({
  f04: ['return (void*)((uint64_t)unk_300 + 12);'],
  f05: ['v = *(uint32_t*)((uint8_t*)unk_20000 + 0x60) + 1;', '*(uint32_t*)((uint8_t*)unk_20000 + 0x60) = v;'],
  f08: ['d = *(double*)((uint8_t*)unk_300 + 0x8);'],
  f13: ['return (void*)((uint64_t)unk_20000 + 96);'],
  f19: ['*(uint32_t*)((uint8_t*)unk_20000 + 0x6C) = v;', 'return (void*)((uint64_t)unk_20000 + 96);'],
  reads: ['x = *(uint8_t*)unk_300 + *(uint16_t*)unk_302;', 'y = *(float*)unk_304;', 'z = *(double*)unk_308;'],
  vector: ['v = __hex_a64_load_q((void*)((uint64_t)unk_300 + 16));'],
  args: ['fn((const char*)unk_300, x, (void*)((uintptr_t)unk_300 + 16));'],
  local: ['void* p;', 'p = unk_300 + 8;', 'fn(x, p);', 'return (char*)p;'],
  cast: ['p = (void*)((uint64_t)unk_300 + 8);', 'return p;'],
})) {
  test('REG-ELF-GUARD-GLOBALS preserves ' + label, () => {
    const bytes = guardWithData();
    for (const read of ['*(uint64_t**)unk_1FFE8', '*(uint64_t**)((uint8_t*)unk_1F000 + 4072)']) {
      const body = typedBody.replaceAll(typedSlot, read).replace('work();', statements.join('\n    '));
      const out = materializeIrV2UnkGlobals(body, {fileBytes:bytes, linkedImageStorage:true, autoWasm:true});
      assert.match(out.text, /g = &__stack_chk_guard;/);
      assert.match(out.text, /if \(saved != __stack_chk_guard\)/);
      for (const line of statements) assert.ok(out.text.includes(line), line);
    }
  });
}

// Spell (T*)unk_1ffe0 as an offset from the unmapped page prefix. Rejecting
// the relocated copy of unk_1ffe0 must not hide that the line was accepted.
const pagedGot = line => line.replace(/(\([\w ]+\*+\))unk_1f(f[0-9a-f]{2})\b/g,
  (_, cast, offset) => cast + '((uint8_t*)unk_1f000 + ' + parseInt(offset, 16) + ')');

test('REG-ELF-GUARD-GLOBALS rejects partial accesses, GOT writes and escaping aliases', () => {
  const {bytes} = dynamicGuardImage();
  // Include the preceding word in the slot's section. A load is disjoint,
  // but a store to the neighboring GOT entry must block the rewrite.
  const d = new DataView(bytes.buffer);
  d.setBigUint64(0x190, 0x1ffe0n, true);
  d.setBigUint64(0x198, 0xfe0n, true);
  d.setBigUint64(0x1a0, 16n, true);
  const body = typedBody.replaceAll(typedSlot, '*(uint64_t**)unk_1FFE8');
  const emit = line => materializeIrV2UnkGlobals(body.replace('work();', line),
    {fileBytes:bytes, linkedImageStorage:true, autoWasm:true}).text;
  // The page spelling shows that both loads are disjoint. A copy of the
  // folded address overlaps the slot's relocation (REG-ELF-GUARD-ROLLBACK).
  const load = 'v = *(uint64_t*)unk_1ffe0;';
  for (const line of [pagedGot(load), 'v = *(uint8_t*)unk_1ffe7;']) assert.match(emit(line), /g = &__stack_chk_guard;/);
  assert.equal(emit(load), body.replace('work();', load));
  for (const line of [
    'v = *(uint16_t*)unk_1ffe7;', 'v = *(uint32_t*)unk_1ffe6;', 'v = *(void**)unk_1ffe4;',
    '__hex_a64_load_q((void*)unk_1ffdc);', 'v = *(int*)unk_300 * (uint8_t*)unk_1ffe8;',
    'v = __hex_a64_load_q((void*)unk_1ffe0);', '*(uint64_t*)unk_1ffe0 = v;',
    '*(uint32_t*)unk_1ffde = v;', 'return (void*)unk_1ffe0;', 'fn((void*)unk_1ffe0);',
    'p = &*(uint32_t*)unk_300;', 'p = &(*(uint32_t*)unk_300);', 'v = *(uint64_t**)unk_300[2];',
    'x = *(unknown*)unk_300;', 'v = *(uint64_t*)unk_fffffffffffffff9;',
    'v = *(uint32_t*)unk_300 + unk_1f000;', 'x = *(uint32_t*)((uint8_t*)unk_1ffe8 + 16);',
    'fn((void*)unk_300, (void*)unk_1ffe8);', 'fn((char*)unk_300 + n);', 'fn(other((void*)unk_300));',
    'p = unk_300 + 8; /* offset */', 'p = unk_300 + 08;', 'p = unk_300 + 18446744073709551615;',
    'p = unk_1f000 + 4068;', 'for (i = 0; i < 2; ++i) {\n    p = unk_1f000 + 8;\n    }',
    'uint64_t* p;\n    p = unk_300 + 8;', 'p = unk_300 + 8;\n    p = q;',
    'p = unk_300 + 8;\n    fn(p, p + 1);', 'p = unk_300 + 8;\n    v = p[i];',
    'p = unk_300 + 8;\n    v = *(p + n);', 'p = unk_1f000 + 8;\n    q = unk_1f000 + 16;',
    'v = *(uint32_t*)unk_300;\n'.repeat(65),
  ]) for (const form of [line, pagedGot(line)]) assert.doesNotMatch(emit(form), /__stack_chk_guard/, form);
});

// REG-ELF-GUARD-SPELLING (Round 6 re-review, gr4 f16/f19/f27). These final
// printer spellings keep a disjoint global use. Every listed counterpart
// writes, indexes or escapes the slot and must keep the original GOT load.
function guardWithData() {
  const {bytes} = dynamicGuardImage();
  bytes[0x148] = 2; // The escaping unk_300 is allocated data in the RX load, not instructions.
  return bytes;
}
function guardWithWideGot() {
  const bytes = guardWithData();
  const d = new DataView(bytes.buffer);
  d.setBigUint64(0x190, 0x1ffe0n, true); // .got also holds the word before the slot
  d.setBigUint64(0x198, 0xfe0n, true);
  d.setBigUint64(0x1a0, 16n, true);
  return bytes;
}
const guardReads = ['*(uint64_t**)unk_1FFE8', '*(uint64_t**)((uint8_t*)unk_1F000 + 4072)'];
const emitGuarded = (fileBytes, read, lines) => materializeIrV2UnkGlobals(
  typedBody.replaceAll(typedSlot, read).replace('work();', lines), {fileBytes, linkedImageStorage:true, autoWasm:true});

for (const [label, good, bad] of [
  ['a returned call', [
    'return puts((const char*)((uint64_t)unk_300 + 12));', 'return (void*)strstr((const char*)a1, (const char*)unk_300);',
    'return printf((const char*)((uint64_t)unk_300 + 12), (uint32_t)a1 /* variadic arguments not fully verified */);',
    'return printf((const char*)unk_300, *(uint32_t*)((uint8_t*)unk_20000 + 0x60));',
  ], [
    'return puts((const char*)unk_1ffe8);', 'return puts((const char*)unk_1ffe0);', 'return fn((uint64_t*)unk_300 + 16285);',
    'return (uint64_t*)fn((void*)unk_300) + 1;', 'return fn(&*(uint64_t*)unk_1ffe0);', 'return fn(*(uint64_t*)unk_1ffe0 = v);',
    'p = unk_300 + 8;\n    return fn(p + 130272);',
  ]],
  ['an assigned call', ['v = fn((const char*)((uint64_t)unk_300 + 12));', 'v = (int64_t)fn(a1, (void*)unk_300);'], [
    'v = fn((void*)unk_1ffe8);', 'unk_1ffe8 = fn((void*)unk_300);', 'v = fn((void*)unk_300) + unk_1ffe8;',
    'p = unk_300 + 8;\n    p = fn(p);', 'v = w = fn((void*)unk_300);',
  ]],
  ['a byte access', ['v = *((uint8_t*)unk_20000 + 0x14);', '*((uint8_t*)unk_20000 + 0x60) = a1;',
    '*((uint8_t*)unk_20000 + 0x14) = (uint32_t)*((uint8_t*)unk_20000 + 0x14) + 1;', 'v = *((uint8_t*)unk_1f000 + 0xfe7);'], [
    'v = *((uint8_t*)unk_1f000 + 0xfe8);', 'v = *((uint8_t*)unk_1f000 + 0xfef);', '*((uint8_t*)unk_1f000 + 0xfe7) = a1;',
    'p = &*((uint8_t*)unk_1f000 + 0xfe0);', '++*((uint8_t*)unk_1f000 + 0xfe7);', 'v = *((uint32_t*)unk_300 + 32570);',
  ]],
  ['a converted load', ['v = (int64_t)*(int32_t*)((uint8_t*)unk_20000 + 0x10);', 'return (uint64_t)(int32_t)*(int16_t*)unk_300;'], [
    'v = (int64_t)*(uint64_t*)unk_1ffe8;', 'p = (uint64_t*)&*(uint64_t*)unk_1ffe0;', 'v = sizeof (uint64_t)*(uint8_t*)unk_300;',
  ]],
  ['a masked load', ['v = a1 & *(uint32_t*)((uint8_t*)unk_20000 + 0x10);', 'v = (a1 + 1) & (uint64_t)*(uint32_t*)unk_300;',
    'v = fn(a1) & *(uint32_t*)unk_300;', 'v = a[1] & (*(uint32_t*)unk_300);', 'if (a1 && *(uint32_t*)unk_300) {\n    }'], [
    'p = &*(uint32_t*)unk_300;', 'p = (&*(uint32_t*)unk_300);', 'p = & ( *(uint32_t*)unk_300 );', 'return &*(uint32_t*)unk_300;',
    'p = (uint8_t*)&*(uint64_t*)unk_1ffe0 + 8;', 'p = (uintptr_t)&*(uint64_t*)unk_1ffe0 + 8;', 'p = (T)&*(uint64_t*)unk_1ffe0 + 1;',
    'p = (int (*)[n + 1])&*(uint64_t*)unk_1ffe0;', 'v = a1 & &*(uint64_t*)unk_1ffe0;', 'v = a1 && &*(uint64_t*)unk_1ffe0;',
    'v = (&*(uint64_t*)unk_1ffe0)[1];', 'v = a1 & *(uint64_t*)unk_1ffe8;',
  ]],
  ['a complemented load', ['v = ~*(uint32_t*)((uint8_t*)unk_20000 + 0x10);', 'v = a1 & ~*(uint32_t*)unk_300;'], ['v = ~*(uint64_t*)unk_1ffe8;']],
  ['a loaded subscript', ['v = tab[*(uint32_t*)((uint8_t*)unk_20000 + 0x10)];'], [
    'v = tab[*(uint64_t*)unk_1ffe8];', 'v = *(uint64_t*)unk_1ffe0[1];', 'p = tab[&*(uint64_t*)unk_1ffe0 - q];',
  ]],
  ['a stored address', ['*(uint64_t*)dst = (uint64_t)unk_20000 + 84;', '*p = (void*)((uint64_t)unk_20000 + 84);',
    '*(uint64_t*)((uint8_t*)a1 + 8) = (uint64_t)unk_300;'], [
    '*(uint64_t*)dst = (uint64_t)unk_1ffe8;', '*p = (void*)((uint64_t)unk_1f000 + 4072);', '*p = (void*)unk_1ffe0;',
    '*p = (void*)((uint64_t)unk_1f000 + 4068);', '*(uint64_t*)dst = (uint64_t)unk_300 + 8 + n;', '*p = (uint64_t*)unk_300 + 16285;',
    '*(uint64_t*)unk_1ffe0 = (uint64_t)unk_300;', '*p = q = (void*)unk_300;', '*p, q = (void*)unk_300;',
    'q = (uint64_t)unk_300 + 8;\n    v = q + 130272;', '*(uint64_t*)&q = (uint64_t)unk_300;',
  ]],
]) {
  test('REG-ELF-GUARD-SPELLING accepts ' + label + ' and rejects its escaping forms', () => {
    const bytes = guardWithWideGot();
    for (const read of guardReads) {
      for (const line of good) {
        const out = emitGuarded(bytes, read, line);
        assert.match(out.text, /g = &__stack_chk_guard;/, line);
        assert.match(out.text, /if \(saved != __stack_chk_guard\)/, line);
        assert.ok(out.text.includes(line), line);
      }
      for (const line of bad.flatMap(line => [line, pagedGot(line)])) assert.doesNotMatch(emitGuarded(bytes, read, line).text, /__stack_chk_guard/, line);
    }
  });
}

// REG-ELF-GUARD-SPLIT. Each line alone looks like a harmless neighboring
// load. Together they write .got, index the slot or take its address.
for (const lines of ['*(uint64_t*)unk_1ffe0\n = v;', 'v = *(uint64_t*)unk_1ffe0\n[1];', 'p = &\n*(uint64_t*)unk_1ffe0;',
  'p = &\n\n    /* ; */\n*(uint64_t*)unk_1ffe0;', 'v = (*(uint64_t**)unk_300\n)[2];']) {
  test('REG-ELF-GUARD-SPLIT rejects ' + JSON.stringify(lines), () => {
    for (const read of guardReads) for (const form of [lines, pagedGot(lines)]) assert.doesNotMatch(emitGuarded(guardWithWideGot(), read, form).text, /__stack_chk_guard/);
  });
}

// .rodata of any length, with [offset, size] STT_OBJECTs.
function guardWithRodata(length, objects = [], va = 0x32000) {
  const bytes = new Uint8Array(0x2000 + length);
  bytes.set(dynamicGuardImage().bytes);
  const d = new DataView(bytes.buffer);
  const set = (p, n) => d.setBigUint64(p, BigInt(n), true);
  d.setUint16(56, 4, true);
  d.setUint32(0x9a8, 1, true); // PT_LOAD, PF_R
  d.setUint32(0x9ac, 4, true);
  [0x2000, va, 0, length, length].forEach((n, i) => set(0x9b0 + i * 8, n));
  bytes.set(new TextEncoder().encode('.rodata\0'), 0x4d0);
  d.setUint32(0x140, 0x50, true);
  [2, va, 0x2000, length].forEach((n, i) => set(0x148 + i * 8, n));
  set(0x2e0, 48 + objects.length * 24);
  objects.forEach(([offset, size], i) => {
    const p = 0x530 + i * 24;
    bytes[p + 4] = 0x11;
    d.setUint16(p + 6, 1, true);
    set(p + 8, va + offset);
    set(p + 16, size);
  });
  return bytes;
}
const returnRodata = (fileBytes, offset) => emitGuarded(fileBytes, guardReads[0],
  'return (void*)((uint64_t)unk_32000 + ' + offset + ');');

// REG-ELF-GUARD-ARRAY. Returning tbl or tbl + 7 (f14/f15) escapes an
// array. Stopping at the first zero in {3, 1, 4, ...} loses later elements,
// and continuing past the object copies the rest of .rodata.
test('REG-ELF-GUARD-ARRAY keeps exactly the returned .rodata object', () => {
  const bytes = guardWithRodata(40000, [[0, 160], [0, 160], [160, 16]]); // alias and neighbor
  const d = new DataView(bytes.buffer);
  d.setUint32(0x2000, 3, true);
  d.setUint32(0x209c, 0x12345678, true);
  for (const offset of [0, 28]) {
    const out = returnRodata(bytes, offset);
    assert.match(out.text, /g = &__stack_chk_guard;/);
    assert.equal(out.unresolvedUnkCount, 0);
    assert.match(out.text, /unk_32000\[160\]/);
    assert.match(out.text, /0x78, 0x56, 0x34, 0x12\n\};/);
  }
});

test('REG-ELF-GUARD-ARRAY fails closed without a provable extent', () => {
  for (const [length, objects] of [[70000, [[0, 65537]]], [40000, [[0, 160], [16, 320]]], [256, [[0, 257]]]]) {
    const out = returnRodata(guardWithRodata(length, objects), 28);
    assert.ok(out.unresolvedUnkCount || out.unresolvedRelocations, JSON.stringify(objects));
  }
});

// REG-ELF-GUARD-LITERAL. pad70000.elf f01 returns "a constant string" next
// to an unrelated 70000-byte object. pad40000.elf copied all 40000 bytes.
for (const length of [40000, 80000]) {
  test('REG-ELF-GUARD-LITERAL returns a compact string from ' + length + ' bytes of .rodata', () => {
    const bytes = guardWithRodata(length, [[64, length - 64]]);
    bytes.set(new TextEncoder().encode('a constant string\0'), 0x2010);
    const out = returnRodata(bytes, 16);
    assert.match(out.text, /g = &__stack_chk_guard;/);
    assert.equal(out.unresolvedUnkCount, 0);
    assert.equal(out.unresolvedRelocations, false);
    assert.match(out.text, /unk_32000\[64\]/);
    assert.match(out.text, /0x61, 0x20, 0x63, 0x6f/);
    assert.ok(out.text.length < 2048);
  });
}

const SYMTAB_TYPE = 0x2c4; // section 7
const setTable = (bytes, at = 0) => {
  const d = new DataView(bytes.buffer);
  d.setUint32(0x2000 + at, 3, true);
  d.setUint32(0x2000 + at + 156, 0x12345678, true);
  return bytes;
};
const withSymtabType = (bytes, type) => {
  bytes[SYMTAB_TYPE] = type;
  return bytes;
};
function assertBacking(out, length) {
  assert.match(out.text, /g = &__stack_chk_guard;/);
  assert.equal(out.unresolvedUnkCount, 0);
  assert.equal(out.unresolvedRelocations, false);
  assert.equal(Number(/unk_32000\[(\d+)\]/.exec(out.text)?.[1]), length);
}
function assertRejected(out, label) {
  assert.ok(out.unresolvedUnkCount || out.unresolvedRelocations, label);
  assert.doesNotMatch(out.text, /__stack_chk_guard/, label);
}

// REG-ELF-GUARD-STRIPPED (Round 6 A-v5 re-review P1-1). In the stripped
// gr2 ELF, f14/f15 returned 64 bytes of tbl[40] and lost tbl[39].
test('REG-ELF-GUARD-STRIPPED backs a returned table to the section end without .symtab', () => {
  for (const offset of [0, 28]) {
    const out = returnRodata(withSymtabType(setTable(guardWithRodata(176, [[0, 160]])), 0), offset);
    assertBacking(out, 176);
    assert.match(out.text, /0x78, 0x56, 0x34, 0x12/);
  }
  // {65, 0, 7} starts like the string "A". Without symbols it proves nothing.
  const letters = withSymtabType(guardWithRodata(176), 0);
  letters.set([65, 0, 0, 0, 0, 0, 0, 0, 7], 0x2000);
  assertBacking(returnRodata(letters, 0), 176);
  // Neither a section above 64 KiB nor one which starts before the copy.
  assertRejected(returnRodata(withSymtabType(setTable(guardWithRodata(70000)), 0), 28), 'oversized');
  assertRejected(returnRodata(withSymtabType(setTable(guardWithRodata(0x1100, [], 0x31000), 0x1000), 0), 28), 'prefix');
});

test('REG-ELF-GUARD-STRIPPED uses .dynsym objects when .symtab is gone', () => {
  const bytes = withSymtabType(setTable(guardWithRodata(40000, [[0, 160]])), 11);
  for (const offset of [0, 28]) assertBacking(returnRodata(bytes, offset), 160);
  assertBacking(returnRodata(bytes, 200), 40000); // not exported: section end
});

test('REG-ELF-GUARD-STRIPPED rejects unsized objects and only trusts bounded text', () => {
  for (const [objects, offset] of [[[[0, 0]], 0], [[[28, 0]], 28], [[[0, 160], [16, 0]], 28], [[[0, 160], [0, 0]], 28]]) {
    assertRejected(returnRodata(setTable(guardWithRodata(176, objects)), offset), JSON.stringify(objects));
  }
  assertBacking(returnRodata(setTable(guardWithRodata(40000, [[0, 160], [160, 0]])), 28), 160);
  assertBacking(returnRodata(setTable(guardWithRodata(176)), 28), 176); // {0, ...} has a .symtab, but is not text
  const text = objects => {
    const bytes = guardWithRodata(4096, objects);
    bytes.set(new TextEncoder().encode('a constant string\0'), 0x2010);
    return bytes;
  };
  assertBacking(returnRodata(text([[64, 32]]), 16), 64);
  assertBacking(returnRodata(text([]), 16), 4096); // no symbol bounds the gap
  assertBacking(returnRodata(text([[20, 32]]), 16), 64); // gap ends at 20, with the usual minimum padding
  const strings = withSymtabType(text([]), 0);
  strings[0x148] = 0x32; // SHF_ALLOC | SHF_MERGE | SHF_STRINGS, one byte
  strings[0x178] = 1;
  assertBacking(returnRodata(strings, 16), 64);
});

// REG-ELF-GUARD-ARRAY (P1-2). escape.elf f_store wrote tbl + 7 to *out and
// out[32] read past the copy. Calls and assignments escape the same way.
for (const [label, lines] of Object.entries({
  stored: '*(uint64_t*)dst = (uint64_t)unk_32000 + 28;',
  'stored pointer': '*a1 = (void*)((uint64_t)unk_32000 + 28);',
  passed: 'fn(a1, (void*)((uint64_t)unk_32000 + 28));',
  'passed and returned': 'return fn((const char*)a1, (void*)((uint64_t)unk_32000 + 28));',
  assigned: 'void* p;\n    p = (void*)((uint64_t)unk_32000 + 28);\n    return p;',
  'assigned offset': 'void* p;\n    p = unk_32000 + 28;\n    fn(p);',
})) {
  test('REG-ELF-GUARD-ARRAY keeps the whole ' + label + ' .rodata object', () => {
    for (const read of guardReads) {
      const out = emitGuarded(setTable(guardWithRodata(40000, [[0, 160]])), read, lines);
      assert.match(out.text, /unk_32000\[160\]/);
      assert.match(out.text, /0x78, 0x56, 0x34, 0x12\n\};/);
      assert.match(out.text, /g = &__stack_chk_guard;/);
      assertRejected(emitGuarded(setTable(guardWithRodata(40000, [[0, 160], [16, 320]])), read, lines), lines);
    }
  });
}

// REG-ELF-GUARD-STRADDLE (P1-3). straddle_hid.elf f15 returns tbl + 7 with
// tbl at 0x2ff0. The copy started at 0x3000, so p[-7] read unrelated bytes.
test('REG-ELF-GUARD-STRADDLE rejects an object which starts before the copied page', () => {
  for (const length of [0x1fff, 0x2000]) {
    const bytes = setTable(guardWithRodata(length, [[0xff0, 160]], 0x31000), 0xff0);
    assertRejected(returnRodata(bytes, 12), 'page');
    assertRejected(emitGuarded(bytes, guardReads[0], '*a1 = (void*)((uint64_t)unk_32000 + 12);'), 'store');
  }
  assertBacking(returnRodata(setTable(guardWithRodata(0x2000, [[0x1000, 160]], 0x31000), 0x1000), 28), 160);
});

// REG-ELF-GUARD-OPERAND (P2-1). GCC 13 and Clang 18 -Werror accept each of
// these casts and prefixes, which leave & unary and the slot address escaped.
const unaryAnd = [
  'p = (uint8_t*)((uint8_t (*const)[4 + 4])&LOAD + 1);', 'p = (uint8_t*)((uint8_t (*restrict)[4 + 4])&LOAD + 1);',
  'p = (uint8_t*)((uint8_t (*volatile)[4 + 4])&LOAD + 1);', 'p = (uint8_t (**)[4 + 4])&LOAD + 1;',
  'p = (uint8_t*)((struct { char a[4 + 4]; }*)&LOAD + 1);', 'p = (uint8_t*)((union { char a[4 + 4]; }*)&LOAD + 1);',
  'p = (__typeof__(p + 0))&LOAD + 1;', 'p = (typeof(p + 0))&LOAD + 1;', 'p = __extension__ &LOAD + 1;',
  'p = __extension__ (uint8_t*)&LOAD + 8;', 'return fn((uint8_t (*const)[4 + 4])&LOAD + 1);', 'p = (uint8_t (*const)[4 + 4])&LOAD;',
];
test('REG-ELF-GUARD-OPERAND accepts & only after a simple operand, never ISO C99 or GNU C unary forms', () => {
  const bytes = guardWithWideGot();
  const loads = ['*(uint64_t*)unk_1ffe0', '*(uint64_t*)((uint8_t*)unk_1f000 + 0xfe0)', '*((uint8_t*)unk_1f000 + 0xfe0)', '*(uint32_t*)unk_300'];
  const more = ['p = (const T)&LOAD;', 'p = (T * const)&LOAD;', 'p = (struct s)&LOAD;', 'p = __real__ &LOAD;', 'v = sizeof &LOAD;',
    'v = _Alignof &LOAD;', 'p = (uint8_t[4])&LOAD;', 'p = typeof(p)&LOAD;', 'v = __attribute__((x)) &LOAD;', 'if (a1 + 1) &LOAD;', 'v = a1 &&&LOAD;',
    'v = fn((T*)a1) & LOAD;', 'v = (a1 * n) & LOAD;'];
  for (const read of guardReads) for (const load of loads) for (const line of [...unaryAnd, ...more]) {
    const text = line.replace('LOAD', load);
    assert.doesNotMatch(emitGuarded(bytes, read, text).text, /__stack_chk_guard/, text);
  }
  for (const read of guardReads) for (const left of ['a1', '0xffULL', '255', '(uint32_t)a1', 'tab[i]', 'tab[3]', '(a1 + 1)', '(a1 >> n)', '(uint64_t)(a1 & 0xff)',
    'fn()', 'fn(a1)', 'fn(a1, 3)', 'fn(a1 + 1, n)', '__hex_popcount(a1)']) {
    for (const op of ['&', '&&']) for (const head of ['v = ', 'return ', 'if (']) {
      const line = head + left + ' ' + op + ' *(uint32_t*)unk_300' + (head === 'if (' ? ') {\n    }' : ';');
      assert.match(emitGuarded(guardWithWideGot(), read, line).text, /g = &__stack_chk_guard;/, line);
    }
  }
});

// REG-ELF-GUARD-PAGE, REG-ELF-GUARD-INDIRECT (P3-1). The receiver of
// unk_1f000 only adds 4072 to reach the slot, and *p can assign a local.
test('REG-ELF-GUARD-PAGE rejects escaping addresses on the slot page or outside the image', () => {
  const bytes = guardWithWideGot();
  for (const read of guardReads) {
    for (const address of ['unk_1f000', '((uint64_t)unk_1f000 + 0x100)', '((uint64_t)unk_1e000 + 0x1100)', 'unk_7000000']) {
      for (const line of ['*p = (void*)' + address + ';', 'return (void*)' + address + ';', 'fn((void*)' + address + ');']) {
        assert.doesNotMatch(emitGuarded(bytes, read, line).text, /__stack_chk_guard/, line);
      }
    }
    assert.doesNotMatch(emitGuarded(bytes, read, '*(uint64_t*)dst = (uint64_t)unk_1f000 + 0x100;').text, /__stack_chk_guard/);
    // An unused single assignment does not escape (REG-ELF-GUARD-ALIAS).
    assert.match(emitGuarded(bytes, read, 'p = unk_1f000 + 0x100;').text, /g = &__stack_chk_guard;/);
  }
});

test('REG-ELF-GUARD-INDIRECT rejects a stored address once a local address is taken', () => {
  const bytes = guardWithWideGot();
  const store = '*p = (uint64_t)unk_300;';
  for (const read of guardReads) {
    for (const lines of ['uint64_t q;\n    uint64_t *p = &q;\n    ' + store + '\n    *(uint64_t*)(q + 0x1fce8) = 0;',
      'p = (uint64_t*)&q;\n    ' + store, 'fn(a1, &q);\n    ' + store, store + '\n    p = a1 ? &q : a1;', 'p = a1 && &q;\n    ' + store, 'p =\n    &q;\n    ' + store]) {
      assert.doesNotMatch(emitGuarded(bytes, read, lines).text, /__stack_chk_guard/, lines);
    }
    for (const lines of [store, 'v = (x * y) & 1;\n    v &= n;\n    if (a1 && n) {\n    }\n    w = a1 & n;\n    ' + store]) {
      assert.match(emitGuarded(bytes, read, lines).text, /g = &__stack_chk_guard;/, lines);
    }
  }
});

test('REG-ELF-GUARD-ROLLBACK restores the input when another relocation is unresolved', () => {
  for (const read of guardReads) {
    const line = 'v = *(uint64_t*)unk_1ffe0;';
    const out = emitGuarded(guardWithWideGot(), read, line);
    assert.equal(out.unresolvedRelocations, true);
    assert.equal(out.addedLines, 0);
    assert.equal(out.text, typedBody.replaceAll(typedSlot, read).replace('work();', line));
  }
});

// REG-ELF-GUARD-REFRESH, REG-ELF-TLS-READONLY (P4-1).
test('REG-ELF-GUARD-REFRESH reads sections again after the image changes in place', () => {
  const bytes = setTable(guardWithRodata(176, [[0, 160]]));
  const d = new DataView(bytes.buffer);
  assertBacking(returnRodata(bytes, 28), 160);
  d.setBigUint64(0x150, 0x40000n, true); // .rodata moves away from the returned address
  d.setBigUint64(0x9b8, 0x40000n, true);
  d.setBigUint64(0x538, 0x40000n, true);
  assertRejected(returnRodata(bytes, 28), 'moved');
  d.setBigUint64(0x150, 0x32000n, true);
  d.setBigUint64(0x9b8, 0x32000n, true);
  bytes[SYMTAB_TYPE] = 0;
  assertBacking(returnRodata(bytes, 28), 176);
});

test('REG-ELF-TLS-READONLY never copies a read-only thread-local template', () => {
  const bytes = setTable(guardWithRodata(176, [[0, 160]]));
  new DataView(bytes.buffer).setBigUint64(0x148, 0x402n, true); // SHF_ALLOC | SHF_TLS
  assert.equal(returnRodata(bytes, 28).unresolvedUnkCount, 1);
  const direct = materializeIrV2UnkGlobals('v = *(uint32_t*)unk_32000;', {fileBytes:bytes, linkedImageStorage:true, autoWasm:true});
  assert.equal(direct.unresolvedUnkCount, 1);
  assert.doesNotMatch(direct.text, /static const/);
});

test('REG-ELF-GUARD-GAP bounds printable and binary tables between sized symbols', () => {
  for (const offset of [16, 44]) {
    const bytes = setTable(guardWithRodata(70000, [[176, 69824], [0, 16]]), 16);
    bytes[0x2000 + offset] = 65; // "A\0" is also the little-endian integer 65.
    const out = returnRodata(bytes, offset);
    assertBacking(out, 176);
    assert.match(out.text, /0x78, 0x56, 0x34, 0x12/);
    bytes[0x2000 + offset] = 3;
    assertBacking(returnRodata(bytes, offset), 176);
  }
  for (const at of [16, 32, 175]) {
    assertRejected(returnRodata(guardWithRodata(256, [[0, 16], [at, 0], [176, 80]]), 44), 'unsized at ' + at);
  }
  const conflict = guardWithRodata(256, [[16, 160], [32, 4]]);
  const d = new DataView(conflict.buffer);
  d.setUint32(0x284, 1, true); // unrelated read-only PROGBITS section
  d.setBigUint64(0x288, 2n, true);
  d.setUint16(0x54e, 6, true); // its symbol incorrectly claims part of the table
  assertRejected(returnRodata(conflict, 44), 'conflicting section');
  const cross = guardWithRodata(0x1100, [], 0x31000);
  cross[0x3000] = 65;
  assertRejected(returnRodata(cross, 0), 'gap starts before base');
  assertBacking(returnRodata(guardWithRodata(0x1100, [[0, 0x1000]], 0x31000), 28), 256);
});

test('REG-ELF-GUARD-STRING requires both string boundaries and no object overlap', () => {
  const strings = (objects = [], va = 0x32000) => {
    const bytes = guardWithRodata(0x1100, objects, va);
    bytes[0x148] = 0x32;
    bytes[0x178] = 1;
    bytes.fill(0x81, 0x2ff0, 0x305f);
    return bytes;
  };
  assertRejected(returnRodata(strings([], 0x31000), 1), 'string starts before base');
  const unterminated = strings();
  unterminated.fill(65, 0x305f);
  assertRejected(returnRodata(unterminated, 0x1000), 'unterminated');
  for (const o of [[0xff0, 1], [0xff0, 0], [0x105f, 1]]) {
    assertRejected(returnRodata(strings([o]), 0x1000), 'overlap ' + o);
  }
  assertBacking(returnRodata(strings([[0x1060, 1]]), 0x1000), 0x1060);
});

test('REG-ELF-GUARD-PROGBITS uses flags even for .rodata1 and unnamed read-only sections', () => {
  for (const name of ['.rodata1', '.custom', '']) {
    const bytes = setTable(guardWithRodata(40000, [[0, 160]]));
    bytes.set(new TextEncoder().encode(name + '\0'), 0x4d0);
    const out = returnRodata(bytes, 28);
    assertBacking(out, 160);
    assert.match(out.text, /0x78, 0x56, 0x34, 0x12/);
  }
  for (const flags of [0, 3, 6, 0x402]) {
    const bytes = guardWithRodata(176);
    new DataView(bytes.buffer).setBigUint64(0x148, BigInt(flags), true);
    assertRejected(returnRodata(bytes, 28), 'flags ' + flags);
  }
});

test('REG-ELF-GUARD-SPACE distinguishes control headers from return expressions across whitespace', () => {
  const bytes = guardWithWideGot();
  for (const read of guardReads) for (const gap of ['  ', '\t']) {
    const tail = '(a1 + 1) &*(uint64_t*)((uint8_t*)unk_1f000 + 0xfe0);';
    for (const keyword of ['if', 'while', 'for', 'switch']) {
      const line = keyword + gap + tail;
      assert.doesNotMatch(emitGuarded(bytes, read, line).text, /__stack_chk_guard/, line);
    }
    assert.doesNotMatch(emitGuarded(bytes, read, 'for' + gap + '(;;) &*(uint32_t*)unk_300;').text, /__stack_chk_guard/);
    assert.match(emitGuarded(bytes, read, 'return' + gap + tail).text, /g = &__stack_chk_guard;/);
  }
});

test('REG-ELF-GUARD-DECAY rejects local array stores and reloaded pointers without an explicit &', () => {
  const bytes = guardWithWideGot();
  for (const read of guardReads) for (const lines of [
    'uint64_t q[1];\n    uint64_t *p = q;\n    *p = (uint64_t)unk_300;\n    *(uint64_t*)(q[0] + 0x1fce8) = 0;',
    'uint64_t q[1];\n    *q = (uint64_t)unk_300;',
    'uint8_t buf[64];\n    *(uint64_t*)buf = (uint64_t)unk_300;',
    'uint8_t stack_frame [n + 8];\n    *p = (uint64_t)unk_300;',
    '*p = (uint64_t)unk_300;\n    *(uint64_t*)(*p + 0x1fce8) = 0;',
    'q = p;\n    *p = (uint64_t)unk_300;\n    v = *q;',
    '**p = (uint64_t)unk_300;',
  ]) assert.doesNotMatch(emitGuarded(bytes, read, lines).text, /__stack_chk_guard/, lines);
});

test('REG-ELF-GUARD-MAPPING rejects assigned addresses outside PT_LOAD and in TLS', () => {
  for (const read of guardReads) {
    const bytes = guardWithRodata(176);
    const assign = addr => emitGuarded(bytes, read, 'void* p;\n    p = (void*)' + addr + ';\n    return p;');
    assertRejected(assign('unk_7000000'), 'unmapped');
    new DataView(bytes.buffer).setBigUint64(0x148, 0x402n, true);
    assertRejected(assign('unk_32000'), 'read-only TLS');
    bytes[0x9ac] = 6;
    assertRejected(assign('unk_32000'), 'writable load with TLS');
  }
});

test('REG-ELF-GUARD-READER ignores unrelated function values and rechecks patched relocations', t => {
  const bytes = guardWithRodata(176);
  bytes[0x51c] = 0x12; // unrelated STT_FUNC in .symtab
  const get = DataView.prototype.getBigUint64;
  let reads = 0;
  t.mock.method(DataView.prototype, 'getBigUint64', function(offset, le) {
    if (this.buffer === bytes.buffer && this.byteOffset + offset === 0x520) ++reads;
    return get.call(this, offset, le);
  });
  assertBacking(returnRodata(bytes, 28), 176);
  assert.equal(reads, 0);
  bytes[0x1c4] = 9; // SHT_REL lacks the proven zero addend
  assert.doesNotMatch(returnRodata(bytes, 28).text, /__stack_chk_guard/);
  bytes[0x1c4] = 4;
  for (const offset of [0x408, 0x40c, 0x458, 0x481]) {
    bytes[offset] ^= 1;
    assert.doesNotMatch(returnRodata(bytes, 28).text, /__stack_chk_guard/);
    bytes[offset] ^= 1;
    assertBacking(returnRodata(bytes, 28), 176);
  }
  assert.equal(reads, 0, 'rejected guard slots also reuse fresh relocation metadata');
});

test('REG-ELF-GUARD-ROLLBACK keeps the original text for an unresolved direct TLS read', () => {
  for (const read of guardReads) {
    const bytes = guardWithRodata(176);
    const line = 'v = *(uint32_t*)unk_32000;';
    const input = typedBody.replaceAll(typedSlot, read).replace('work();', line);
    const resolved = emitGuarded(bytes, read, line);
    assert.equal(resolved.unresolvedUnkCount, 0);
    assert.match(resolved.text, /g = &__stack_chk_guard;/);

    new DataView(bytes.buffer).setBigUint64(0x148, 0x402n, true); // SHF_ALLOC | SHF_TLS
    const pending = emitGuarded(bytes, read, line);
    assert.equal(pending.unresolvedRelocations, false);
    assert.equal(pending.unresolvedUnkCount, 1);
    assert.equal(pending.text, input);
    assert.equal(pending.addedLines, 0);
  }
});

for (const [machine, copy, tlsdesc] of [[183, 1024, 1031], [62, 5, 36]]) {
  test('REG-ELF-WRITE-SPAN covers COPY and TLSDESC tails for machine ' + machine, () => {
    function image(kind, size) {
      const bytes = typedGuardImage({relocType:kind, symbolName:'object'});
      const d = new DataView(bytes.buffer);
      d.setUint16(18, machine, true);
      d.setBigUint64(0xa0, 128n, true);
      d.setBigUint64(0xa8, 128n, true);
      d.setBigUint64(0x1a0, 128n, true);
      d.setUint16(0x45e, 2, true);
      d.setBigUint64(0x460, 0x2008n, true);
      if (size === null) d.setUint32(0x40c, 2, true); // beyond .dynsym
      else d.setBigUint64(0x468, BigInt(size), true);
      return bytes;
    }
    for (const type of ['uint32_t', 'uint64_t']) {
      const read = (fileBytes, addr) => materializeIrV2UnkGlobals(
        type + ' f(void) { return *(' + type + ' *)unk_' + addr.toString(16) + '; }', {fileBytes});
      for (const [kind, size, addr] of [[copy, 64, 0x2018], [copy, 0, 0x2018],
        [copy, null, 0x2018], [tlsdesc, 0, 0x2010]]) {
        const out = read(image(kind, size), addr);
        assert.equal(out.unresolvedRelocations, true, [type, kind, size, addr].join('/'));
        assert.equal(out.addedLines, 0);
      }
      assert.ok(read(image(copy, 64), 0x2048).addedLines > 0);
      assert.ok(read(image(tlsdesc, 0), 0x2018).addedLines > 0);
    }
  });
}

for (const initial of [0, 999]) {
  test('REG-ELF-RELOC-REFRESH rechecks non-guard edits from type ' + initial, () => {
    const fileBytes = makeElf();
    const d = new DataView(fileBytes.buffer);
    for (const kind of [initial, 999 - initial, initial]) {
      d.setUint32(0x408, kind, true);
      const out = materializeIrV2UnkGlobals(pointerOnly, {fileBytes});
      assert.equal(out.unresolvedRelocations, kind !== 0);
      assert.equal(out.addedLines > 0, kind === 0);
    }
  });
}

test('REG-ELF-FOREIGN-RELOC never builds AArch64 relative pointers or misses COPY tails on EM_RISCV', () => {
  const fileBytes = makeElf(true);
  const d = new DataView(fileBytes.buffer);
  d.setUint16(16, 3, true);
  d.setUint16(18, 243, true);
  d.setBigUint64(0x1c8, 2n, true);
  const out = materializeIrV2UnkGlobals(pointerOnly, {fileBytes});
  assert.equal(out.unresolvedRelocations, true);
  assert.equal(out.addedLines, 0);
  assert.equal(out.text, pointerOnly);

  // R_RISCV_COPY (4) on a 64-byte object at 0x2008 overwrites 0x2018 (+16).
  // Unsupported e_machine write widths are unknown, so fail closed on any read.
  const copyImg = typedGuardImage({relocType:4, symbolName:'object'});
  const cd = new DataView(copyImg.buffer);
  cd.setUint16(18, 243, true);
  cd.setBigUint64(0xa0, 128n, true);
  cd.setBigUint64(0xa8, 128n, true);
  cd.setBigUint64(0x1a0, 128n, true);
  cd.setUint16(0x45e, 2, true);
  cd.setBigUint64(0x460, 0x2008n, true);
  cd.setBigUint64(0x468, 64n, true);
  const tail = materializeIrV2UnkGlobals('uint32_t f(void) { return *(uint32_t *)unk_2018; }', {fileBytes:copyImg});
  assert.equal(tail.unresolvedRelocations, true);
  assert.equal(tail.addedLines, 0);

  // Extended ELF header counts (SHN_XINDEX: e_shnum == 0 with shdr[0].sh_size > 0,
  // and PN_XNUM: e_phnum == 0xffff) cannot be bounded without extended parsing.
  for (const mutate of [
    v => { v.setUint16(60, 0, true); v.setBigUint64(0x100 + 32, 0xff00n, true); }, // SHN_XINDEX
    v => v.setUint16(56, 0xffff, true), // PN_XNUM
  ]) {
    const ext = typedGuardImage({relocType:0});
    mutate(new DataView(ext.buffer));
    const extOut = materializeIrV2UnkGlobals('uint32_t f(void) { return *(uint32_t *)unk_2008; }', {fileBytes:ext});
    assert.equal(extOut.unresolvedRelocations, true);
    assert.equal(extOut.addedLines, 0);
  }
});

test('REG-ELF-RELOC-REFRESH linked scalar edits never index 50,000 unrelated functions', t => {
  const fileBytes = new Uint8Array(0x500 + 50000 * 24);
  fileBytes.set(typedGuardImage({relocType:0}));
  const d = new DataView(fileBytes.buffer);
  d.setUint16(60, 7, true);
  const sym = 0x100 + 6 * 64;
  d.setUint32(sym + 4, 2, true);
  d.setBigUint64(sym + 24, 0x500n, true);
  d.setBigUint64(sym + 32, 50000n * 24n, true);
  d.setUint32(sym + 40, 5, true);
  d.setBigUint64(sym + 56, 24n, true);
  for (let p = 0x500; p < fileBytes.length; p += 24) {
    fileBytes[p + 4] = 0x12;
    d.setBigUint64(p + 8, BigInt(p), true);
    d.setBigUint64(p + 16, 4n, true);
  }
  let reads = 0;
  const get = DataView.prototype.getBigUint64;
  t.mock.method(DataView.prototype, 'getBigUint64', function(offset, le) {
    if (this.buffer === fileBytes.buffer && this.byteOffset + offset >= 0x500) reads++;
    return get.call(this, offset, le);
  });
  for (const kind of [0, 999, 0]) {
    d.setUint32(0x408, kind, true);
    const out = materializeIrV2UnkGlobals('uint32_t f(void) { return *(uint32_t *)unk_2008; }',
      {fileBytes, linkedImageStorage:true});
    assert.equal(out.unresolvedRelocations, kind !== 0);
  }
  assert.equal(reads, 0);
});

test('REG-ELF-RELOC-STRING a constructor cannot copy a string overwritten by the loader', () => {
  const fileBytes = makeElf(true);
  const d = new DataView(fileBytes.buffer);
  d.setBigUint64(0x1e0, 48n, true);
  d.setBigUint64(0x418, 0x2002n, true); // overwrites the terminating NUL
  d.setBigUint64(0x420, 999n, true);
  const out = materializeIrV2UnkGlobals(pointerOnly, {fileBytes});
  assert.equal(out.unresolvedRelocations, true);
  assert.equal(out.addedLines, 0);
  assert.equal(out.text, pointerOnly);
});

for (const [name, type] of [['scalar', 'uint32_t'], ['group', 'uint64_t']]) {
  test('REG-ELF-AUTH-TLSDESC covers the second descriptor word for a ' + name + ' read', () => {
    const fileBytes = typedGuardImage({relocType:1043, symbolName:'object'});
    const read = addr => materializeIrV2UnkGlobals(
      type + ' f(void) { return *(' + type + ' *)unk_' + addr + '; }', {fileBytes});
    assert.ok(read('2018').addedLines > 0);
    const overlap = read('2010'); // AUTH_TLSDESC at 0x2008
    assert.equal(overlap.unresolvedRelocations,true);
    assert.equal(overlap.addedLines,0);
  });
}

test('REG-ELF-AUTH-TLSDESC rejects a guard slot in the second word', () => {
  const fileBytes = typedGuardImage();
  const d = new DataView(fileBytes.buffer);
  // Extend the writable mapping to include both descriptor positions.
  d.setBigUint64(0x88,0x378n,true);
  d.setBigUint64(0x90,0x1ff8n,true);
  d.setBigUint64(0x1e0,48n,true);
  d.setBigUint64(0x420,1043n,true);
  const emit = distance => {
    d.setBigUint64(0x418,0x2008n - distance,true);
    return materializeIrV2UnkGlobals(typedBody,{fileBytes});
  };
  assert.match(emit(16n).text,/extern unsigned long __stack_chk_guard;/);
  assert.equal(emit(8n).text,typedBody);
});

test('REG-ELF-AUTH-TLSDESC rejects a RELRO string table in the second word', () => {
  // One relative pointer to "AB" at the beginning of a GNU_RELRO page.
  const fileBytes = new Uint8Array(0x2000);
  fileBytes.set(makeElf(true));
  const d = new DataView(fileBytes.buffer);
  const set = (p,n) => d.setBigUint64(p,BigInt(n),true);
  fileBytes[6] = 1;
  d.setUint16(16,3,true);
  d.setUint16(18,183,true);
  d.setUint32(20,1,true);
  set(32,0x600);
  d.setUint16(52,64,true);
  d.setUint16(54,56,true);
  d.setUint16(56,4,true);
  d.setUint16(60,5,true);
  d.setUint16(62,4,true);
  const segment = (i,type,flags,offset,addr,size,mem = size) => {
    const p = 0x600 + 56*i;
    d.setUint32(p,type,true);
    d.setUint32(p+4,flags,true);
    set(p+8,offset);
    set(p+16,addr);
    set(p+32,size);
    set(p+40,mem);
  };
  segment(0,1,4,0,0x1000,0x800);
  segment(1,1,6,0xff0,0x2ff0,0x1010,0x11010);
  segment(2,0x6474e552,4,0x1000,0x3000,0x1000);
  segment(3,2,4,0x500,0x1500,64);
  fileBytes.set(new TextEncoder().encode('\0.data.rel.ro\0.rodata\0'),0x480);
  d.setUint32(0x204,3,true); // .shstrtab
  set(0x218,0x480);
  set(0x220,32);
  d.setUint32(0x140,1,true);
  set(0x150,0x3000);
  set(0x158,0x1000);
  set(0x160,8);
  d.setUint32(0x180,14,true);
  set(0x190,0x1380);
  set(0x1c8,2);
  set(0x1d0,0x1400);
  set(0x1e0,48);
  [7,0x1400,8,48,9,24,0,0].forEach((v,i) => set(0x500 + i*8,v));
  set(0x400,0x3000);
  set(0x410,0x1380);
  set(0x420,1043);
  const code = 'extern unsigned char unk_3000[];\nvoid* pick(void)\n{\n    return *(void**)unk_3000;\n}';
  const emit = distance => {
    set(0x418,0x3000-distance);
    return materializeIrV2UnkGlobals(code,{fileBytes,linkedImageStorage:true,autoWasm:true});
  };
  assert.match(emit(16).text,/__hex_reloc_table_3000/);
  assert.equal(emit(8).text,code);
});

for (const [name,offset,stride] of [
  ['truncated shdr[0]',0x4f0,64], ['past-EOF shoff',0x501,64], ['short shentsize',0x100,32],
]) test('REG-ELF-SHDR-ZERO refuses ' + name + ' with zero section count', () => {
  const fileBytes = typedGuardImage({relocType:0});
  const d = new DataView(fileBytes.buffer);
  d.setUint16(60,0,true);
  const read = () => materializeIrV2UnkGlobals('uint32_t f(void) { return *(uint32_t *)unk_2008; }',{fileBytes});
  d.setBigUint64(40,BigInt(fileBytes.length),true);
  assert.ok(read().addedLines > 0);
  d.setBigUint64(40,BigInt(offset),true);
  d.setUint16(58,stride,true);
  const out = read();
  assert.equal(out.unresolvedRelocations,true);
  assert.equal(out.addedLines,0);
});

test('#10321: streamed RELR carries its cursor across WASM batches and never retries in JS', async t => {
  const {getHexEngineExports, resetHexEngineForTest} = await import('../js/core/hex-engine-wasm.js');
  resetHexEngineForTest();
  t.after(resetHexEngineForTest);
  const Native = WebAssembly.Instance;
  const batches = [], sizes = [];
  let unavailable = false;
  try {
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return {exports:{...ex, hex_ida_cleanup(ptr, bytes, n, machine, op) {
        if (op === 27) {
          batches.push(n);
          sizes.push(bytes);
          if (unavailable) return -1;
        }
        return ex.hex_ida_cleanup(ptr, bytes, n, machine, op);
      }}};
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance = Native; }
  const fileBytes = new Uint8Array(0x500 + 1025 * 8);
  fileBytes.set(makeElf());
  const d = new DataView(fileBytes.buffer);
  d.setUint32(0x1c4, 19, true);
  d.setBigUint64(0x1d8, 0x500n, true);
  d.setBigUint64(0x1e0, 1025n * 8n, true);
  d.setBigUint64(0x1f8, 8n, true);
  for (let i = 0; i < 1024; ++i) d.setBigUint64(0x500 + 8*i, 0xff8n, true);
  d.setBigUint64(0x500 + 8*1024, 3n, true); // first bit covers 0x1000
  const run = autoWasm => materializeIrV2UnkGlobals(pointerOnly, {fileBytes, autoWasm});
  assert.equal(run(true).unresolvedRelocations, true);
  assert.deepEqual(batches, [1024, 1]);
  d.setBigUint64(0x500 + 8*1024, 1n, true);
  assert.ok(run(true).addedLines > 0);
  const padded = new Uint8Array(0x500 + 50000 * 24);
  padded.set(makeElf(true));
  assert.ok(materializeIrV2UnkGlobals(pointerOnly, {fileBytes:padded, autoWasm:true}).addedLines > 0);
  assert.equal(sizes.at(-1), 72, 'one RELA uses 72 bytes irrespective of the image size');
  unavailable = true;
  assert.equal(run(false).text, pointerOnly);
  assert.throws(() => run(true), {code:'AUTO_WASM_REQUIRED', domain:'elf_relocation_spans'});
});
