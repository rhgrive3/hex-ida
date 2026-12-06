import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyIrV2UnkMaterialization,
  irV2SignatureLeaksCalleeSavedInputs,
  materializeIrV2UnkGlobals,
  postprocessWasmGeneralC,
} from '../js/core/hex-engine-bridge.js';

function buildMinimalElf64({
  phdrs = [],
  shdrs = [],
  shstrtab = '\0.shstrtab\0.rodata\0.data\0.bss\0.rela.dyn\0',
  payload = new Uint8Array(0),
} = {}) {
  const ehdrSize = 64;
  const phdrSize = 56;
  const shdrSize = 64;
  const phoff = phdrs.length > 0 ? ehdrSize : 0;
  const dataStart = ehdrSize + phdrs.length * phdrSize;
  const shstrBytes = new TextEncoder().encode(shstrtab);
  const shoff = dataStart + payload.length + shstrBytes.length;
  const totalSize = shoff + shdrs.length * shdrSize;
  const buf = new Uint8Array(totalSize);
  const dv = new DataView(buf.buffer);

  // ELF64 little-endian header
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 2; buf[5] = 1; buf[6] = 1;
  dv.setUint16(16, 3, true); // ET_DYN
  dv.setUint16(18, 183, true); // EM_AARCH64
  dv.setUint32(20, 1, true);
  dv.setBigUint64(32, BigInt(phoff), true);
  dv.setBigUint64(40, BigInt(shoff), true);
  dv.setUint16(52, ehdrSize, true);
  dv.setUint16(54, phdrSize, true);
  dv.setUint16(56, phdrs.length, true);
  dv.setUint16(58, shdrSize, true);
  dv.setUint16(60, shdrs.length, true);
  dv.setUint16(62, shdrs.length > 0 ? 1 : 0, true); // .shstrtab at index 1

  for (let i = 0; i < phdrs.length; i += 1) {
    const p = phdrs[i];
    const off = phoff + i * phdrSize;
    dv.setUint32(off + 0, p.type ?? 1, true);
    dv.setUint32(off + 4, p.flags ?? 4, true);
    dv.setBigUint64(off + 8, BigInt(p.offset ?? 0), true);
    dv.setBigUint64(off + 16, BigInt(p.vaddr ?? 0), true);
    dv.setBigUint64(off + 24, BigInt(p.vaddr ?? 0), true);
    dv.setBigUint64(off + 32, BigInt(p.filesz ?? 0), true);
    dv.setBigUint64(off + 40, BigInt(p.memsz ?? 0), true);
    dv.setBigUint64(off + 48, 0x1000n, true);
  }

  buf.set(payload, dataStart);
  const shstrOff = dataStart + payload.length;
  buf.set(shstrBytes, shstrOff);

  for (let i = 0; i < shdrs.length; i += 1) {
    const s = shdrs[i];
    const off = shoff + i * shdrSize;
    const nameIdx = s.name ? shstrtab.indexOf(s.name) : 0;
    dv.setUint32(off + 0, nameIdx >= 0 ? nameIdx : 0, true);
    dv.setUint32(off + 4, s.type ?? 0, true);
    dv.setBigUint64(off + 8, BigInt(s.flags ?? 0), true);
    dv.setBigUint64(off + 16, BigInt(s.addr ?? 0), true);
    dv.setBigUint64(off + 24, BigInt(s.isShstr ? shstrOff : (s.offset ?? 0)), true);
    dv.setBigUint64(off + 32, BigInt(s.isShstr ? shstrBytes.length : (s.size ?? 0)), true);
    dv.setUint32(off + 40, s.link ?? 0, true);
    dv.setUint32(off + 44, s.info ?? 0, true);
    dv.setBigUint64(off + 48, 8n, true);
    dv.setBigUint64(off + 56, BigInt(s.entsize ?? 0), true);
  }

  return { buf, dataStart };
}

test('1. Truncated file-backed PT_LOAD fails closed instead of zero-filling like BSS', () => {
  const full = buildMinimalElf64({
    phdrs: [{ type: 1, flags: 4, offset: 0, vaddr: 0x1000, filesz: 0x1000, memsz: 0x1000 }],
  });
  // Truncate fileBytes so p_filesz extends past fileBytes.length
  const truncated = full.buf.subarray(0, 128);
  const code = '#include <stdint.h>\nuint8_t f(void) { return *(uint8_t *)(unk_1000 + 0x200); }\n';
  const res = materializeIrV2UnkGlobals(code, { fileBytes: truncated });
  assert.ok(res.unresolvedUnkCount > 0);
  assert.equal(res.addedLines, 0);
  assert.equal(res.text, code);
});

test('2. Unmapped hole inside materialized range fails closed', () => {
  const sections = [
    { name: '.rodata', address: 0x1000, size: 16, writable: false },
    // Hole at [0x1010, 0x1040)
    { name: '.rodata.2', address: 0x1040, size: 32, writable: false },
  ];
  const readBytes = (_addr, len) => new Uint8Array(len).fill(0x41);
  const code = '#include <stdint.h>\nuint8_t f(void) { return *(uint8_t *)(unk_1000 + 0x40); }\n';
  const res = materializeIrV2UnkGlobals(code, { sections, readBytes });
  assert.ok(res.unresolvedUnkCount > 0);
  assert.equal(res.addedLines, 0);
  assert.equal(res.text, code);
});

test('3. Overlapping read-only unk_<hex> ranges share one backing array', () => {
  const payload = new Uint8Array(512);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
  const { buf } = buildMinimalElf64({
    phdrs: [{ type: 1, flags: 4, offset: 0, vaddr: 0x1000, filesz: 0x200, memsz: 0x200 }],
    payload,
  });
  const code =
    '#include <stdint.h>\n' +
    'uint8_t f(void) { return *(uint8_t *)(unk_1000 + 8) + *(uint8_t *)(unk_1020 + 4); }\n';
  const res = materializeIrV2UnkGlobals(code, { fileBytes: buf });
  assert.equal(res.unresolvedUnkCount, 0);
  assert.equal(res.unresolvedRelocations, false);
  assert.ok(res.addedLines > 0);
  assert.ok(res.text.includes('static const uint8_t __hex_unk_ro_1000['));
  assert.ok(res.text.includes('#define unk_1000 (__hex_unk_ro_1000 + 0)'));
  assert.ok(res.text.includes('#define unk_1020 (__hex_unk_ro_1000 + 32)'));
});

test('Overlapping ELF ranges share a mutable backing array with ELF alignment', () => {
  const offset = 64 + 2 * 56;
  const { buf } = buildMinimalElf64({
    phdrs: [
      { flags: 4, offset, vaddr: 0x1000, filesz: 0x100, memsz: 0x100 },
      { flags: 6, offset: offset + 0x100, vaddr: 0x1100, filesz: 0x100, memsz: 0x100 },
    ],
    payload: new Uint8Array(0x200),
  });
  const code = 'int f(void) { *(uint8_t *)(unk_10e0 + 0x20) = 1; return unk_10c1 + 0x1f == unk_10e0; }';
  const result = materializeIrV2UnkGlobals(code, { fileBytes: buf });
  assert.equal(result.unresolvedUnkCount, 0);
  assert.match(result.text, /static uint8_t __hex_unk_seg_10c1\[/);
  assert.ok(result.text.includes('#define unk_10c1 (__hex_unk_seg_10c1 + 1)'));
  assert.ok(result.text.includes('#define unk_10e0 (__hex_unk_seg_10c1 + 32)'));
});

test('4. Deduplicated R_AARCH64_RELATIVE string literal preserves pointer identity', () => {
  // Payload layout: [0..15]="hello\0", [16..31]=rela0, [40..63]=rela1 (2 * 24 bytes)
  const payload = new Uint8Array(64);
  const strBytes = new TextEncoder().encode('hello\0');
  payload.set(strBytes, 0);

  const phdrs = [
    { type: 1, flags: 4, offset: 0, vaddr: 0x1000, filesz: 0x200, memsz: 0x200 },
    { type: 1, flags: 6, offset: 0, vaddr: 0x20000, filesz: 0x80, memsz: 0x80 },
  ];
  // Compute dataStart = 64 + 2*56 = 176
  const dataStart = 64 + 2 * 56;
  const strVa = 0x1000 + dataStart;
  const relaOff = dataStart + 16;
  const dvPayload = new DataView(payload.buffer);
  // Reloc 0: offset=0x20000, type=1027 (R_AARCH64_RELATIVE), addend=strVa
  dvPayload.setBigUint64(16 + 0, 0x20000n, true);
  dvPayload.setBigUint64(16 + 8, 1027n, true);
  dvPayload.setBigInt64(16 + 16, BigInt(strVa), true);
  // Reloc 1: offset=0x20008, type=1027, addend=strVa (same target!)
  dvPayload.setBigUint64(40 + 0, 0x20008n, true);
  dvPayload.setBigUint64(40 + 8, 1027n, true);
  dvPayload.setBigInt64(40 + 16, BigInt(strVa), true);

  const { buf } = buildMinimalElf64({
    phdrs,
    shdrs: [
      { name: '', type: 0 },
      { name: '.shstrtab', type: 3, isShstr: true },
      { name: '.rodata', type: 1, flags: 0x22 /* SHF_ALLOC|SHF_STRINGS */, addr: strVa, offset: dataStart, size: 16, entsize: 1 },
      { name: '.rela.dyn', type: 4, flags: 2, addr: 0x1000 + relaOff, offset: relaOff, size: 48, entsize: 24 },
    ],
    payload,
  });

  const code = '#include <stdint.h>\nuint64_t f(void) { return *(uint64_t *)unk_20000 + ((uint64_t *)unk_20000)[1]; }\n';
  const res = materializeIrV2UnkGlobals(code, { fileBytes: buf });
  assert.equal(res.unresolvedUnkCount, 0);
  assert.equal(res.unresolvedRelocations, false);
  const strIdent = `__hex_reloc_str_${strVa.toString(16)}`;
  assert.ok(res.text.includes(`static const char ${strIdent}[] = "hello";`));
  const matches = res.text.match(new RegExp(`&${strIdent}\\[0\\]`, 'g')) || [];
  assert.equal(matches.length, 2, 'both relocations must share the same deduplicated string symbol');
});

test('5. >64 KiB access and unbounded dynamic subscript fail closed', () => {
  const sections = [{ name: '.rodata', address: 0x1000, size: 0x20000, writable: false }];
  const readBytes = (_addr, len) => new Uint8Array(len);

  const bigConst = '#include <stdint.h>\nuint8_t f(void) { return *(uint8_t *)(unk_1000 + 0x10010); }\n';
  const r1 = materializeIrV2UnkGlobals(bigConst, { sections, readBytes });
  assert.ok(r1.unresolvedUnkCount > 0);
  assert.equal(r1.addedLines, 0);

  const dynSub = '#include <stdint.h>\nuint8_t f(int i) { return ((uint8_t *)unk_1000)[i]; }\n';
  const r2 = materializeIrV2UnkGlobals(dynSub, { sections, readBytes });
  assert.ok(r2.unresolvedUnkCount > 0);
  assert.equal(r2.addedLines, 0);
});

test('6. Valid writable .data + .bss materializes mutable uint8_t array with zero-filled BSS', () => {
  const payload = new Uint8Array(256).fill(0x2a);
  const { buf } = buildMinimalElf64({
    phdrs: [{ type: 1, flags: 6 /* PF_R|PF_W */, offset: 0, vaddr: 0x20000, filesz: 0x100, memsz: 0x400 }],
    payload,
  });
  const code = '#include <stdint.h>\nvoid f(void) { *(uint32_t *)(unk_20000 + 0x200) = 1; }\n';
  const res = materializeIrV2UnkGlobals(code, { fileBytes: buf });
  assert.equal(res.unresolvedUnkCount, 0);
  assert.equal(res.unresolvedRelocations, false);
  assert.ok(res.text.includes('static uint8_t unk_20000[1024]'));
  assert.ok(!res.text.includes('static const uint8_t unk_20000'));
});


test('7. Disconnected writable PT_LOAD does not extend a read-only constant', () => {
  const start = 64 + 2 * 56;
  const { buf } = buildMinimalElf64({
    phdrs: [
      { type: 1, flags: 4, offset: start, vaddr: 0x1000, filesz: 64, memsz: 64 },
      { type: 1, flags: 6, offset: start + 64, vaddr: 0x2000, filesz: 64, memsz: 64 },
    ],
    payload: new Uint8Array(128).fill(0x2a),
  });
  const code = '#include <stdint.h>\nuint32_t f(void) { return *(uint32_t *)unk_1000; }\n';
  const res = materializeIrV2UnkGlobals(code, { fileBytes: buf });
  assert.equal(res.unresolvedUnkCount, 0);
  assert.ok(res.addedLines > 0);
  const invalid = materializeIrV2UnkGlobals(
    '#include <stdint.h>\nuint32_t f(void) { return *(uint32_t *)(unk_1000 + 0x1000); }\n',
    { fileBytes: buf },
  );
  assert.ok(invalid.unresolvedUnkCount > 0);
  assert.equal(invalid.addedLines, 0);
});

// IR v2 C printer output declares every referenced fallback global above the
// signature as `extern unsigned char unk_<hex>[];`.
function roElf(bytes, vaddr = 0x1000) {
  const start = 64 + 56;
  return buildMinimalElf64({
    phdrs: [{ type: 1, flags: 4, offset: start, vaddr, filesz: bytes, memsz: bytes }],
    payload: new Uint8Array(bytes).map((_, i) => i & 0xff),
  }).buf;
}

test('8. Extern declaration does not block materialization and is replaced by the definition', () => {
  const code =
    '#include <stdint.h>\n' +
    'extern unsigned char unk_1000[];\n' +
    'uint32_t f(void) { return *(uint32_t *)unk_1000; }\n';
  const res = materializeIrV2UnkGlobals(code, { fileBytes: roElf(64) });
  assert.equal(res.unresolvedUnkCount, 0);
  assert.equal(res.unresolvedRelocations, false);
  assert.ok(res.text.includes('static const uint8_t unk_1000[64]'));
  assert.ok(!res.text.includes('extern unsigned char unk_1000[];'));
  const before = code.split('\n');
  const after = res.text.split('\n');
  assert.equal(after.length - before.length, res.addedLines);
  assert.equal(after.indexOf(before[2]), 2 + res.addedLines);
});

test('9. Grouped members drop their externs; non-materialized externs stay', () => {
  const code =
    '#include <stdint.h>\n' +
    'extern unsigned char unk_1000[];\n' +
    'extern unsigned char unk_1020[];\n' +
    'extern unsigned char unk_9000[];\n' +
    'uint8_t f(void) { return *(uint8_t *)(unk_1000 + 8) + *(uint8_t *)(unk_1020 + 4); }\n';
  const res = materializeIrV2UnkGlobals(code, { fileBytes: roElf(0x200) });
  assert.equal(res.unresolvedUnkCount, 0);
  assert.ok(res.text.includes('#define unk_1000 (__hex_unk_ro_1000 + 0)'));
  assert.ok(res.text.includes('#define unk_1020 (__hex_unk_ro_1000 + 32)'));
  assert.ok(!res.text.includes('extern unsigned char unk_1000[];'));
  assert.ok(!res.text.includes('extern unsigned char unk_1020[];'));
  // unk_9000 is declared but not used, so it is not materialized: keep it.
  assert.ok(res.text.includes('extern unsigned char unk_9000[];'));
  assert.equal(res.text.split('\n').length - code.split('\n').length, res.addedLines);
});

test('10. Fail-closed results keep the extern declarations unchanged', () => {
  const code =
    '#include <stdint.h>\n' +
    'extern unsigned char unk_1000[];\n' +
    'uint8_t f(void) { return *(uint8_t *)(unk_1000 + 0x200); }\n';
  const truncated = roElf(0x1000).subarray(0, 128);
  const res = materializeIrV2UnkGlobals(code, { fileBytes: truncated });
  assert.ok(res.unresolvedUnkCount > 0);
  assert.equal(res.addedLines, 0);
  assert.equal(res.text, code);

  const noSource = materializeIrV2UnkGlobals(code, {});
  assert.equal(noSource.text, code);
  assert.equal(noSource.addedLines, 0);

  const externOnly = '#include <stdint.h>\nextern unsigned char unk_1000[];\nvoid f(void) { }\n';
  const r3 = materializeIrV2UnkGlobals(externOnly, { fileBytes: roElf(64) });
  assert.equal(r3.text, externOnly);
  assert.equal(r3.addedLines, 0);
  assert.equal(r3.unresolvedUnkCount, 0);
});

test('11. Linemap stays aligned when the net line shift is zero or positive', () => {
  const body = [
    '#include <stdint.h>',
    'extern unsigned char unk_1000[];',
    'uint32_t f(void)',
    '{',
    '  return *(uint32_t *)unk_1000;',
    '}',
    '',
  ];
  const cases = [
    { bytes: 16, expectNet: 0 }, // one definition line replaces one extern line
    { bytes: 64, expectNet: 5 }, // six definition lines replace one extern line
  ];
  for (const { bytes, expectNet } of cases) {
    const raw = body.join('\n');
    const post = postprocessWasmGeneralC(raw, { emitterId: 1 });
    assert.equal(post.bypassedForIrV2, true);
    const mat = materializeIrV2UnkGlobals(post.text, { fileBytes: roElf(bytes) });
    assert.equal(mat.unresolvedUnkCount, 0);
    assert.equal(mat.addedLines, expectNet);
    applyIrV2UnkMaterialization(post, mat);
    assert.equal(post.text, mat.text);
    assert.ok(!post.text.includes('extern unsigned char unk_1000[];'));
    assert.ok(post.text.includes(`static const uint8_t unk_1000[${bytes}]`));
    // Linemap entries are 1-based printer lines at or below the signature;
    // the bridge maps them with `rawLineNo + post.addedLines`.
    for (const rawLineNo of [3, 4, 5, 6]) {
      const lineNo = rawLineNo + post.addedLines;
      assert.equal(post.lines[lineNo - 1], body[rawLineNo - 1], `bytes=${bytes} raw line ${rawLineNo}`);
    }
  }
});

test('12. applyIrV2UnkMaterialization leaves unchanged text alone', () => {
  const raw = '#include <stdint.h>\nextern unsigned char unk_1000[];\nvoid f(void) { }\n';
  const post = postprocessWasmGeneralC(raw, { emitterId: 1 });
  applyIrV2UnkMaterialization(post, { text: raw, addedLines: 0 });
  assert.equal(post.text, raw);
  assert.equal(post.addedLines, 0);
});

test('IR v2 signature that exposes a callee-saved register as an input is detected', () => {
  const sig = (params) => `#include <stdint.h>\nuint32_t func0(${params})\n{\n    return 0;\n}\n`;
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(sig('uint64_t a1, uint64_t in_x29, uint64_t in_x30')), true);
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(sig('void* a1, uint64_t in_x19')), true);
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(sig('double fa1, double in_v8')), true);
  // Arguments, and caller-saved registers read before written, are not callee-saved inputs.
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(sig('uint64_t a1, uint64_t a2')), false);
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(sig('uint64_t a1, uint64_t in_x9')), false);
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(sig('double fa1, double in_v16')), false);
  // Only the signature counts, not a body that happens to mention the name.
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(
    '#include <stdint.h>\nuint32_t func0(uint64_t a1)\n{\n    uint64_t in_x29 = 0;\n    return 0;\n}\n'), false);
  assert.equal(irV2SignatureLeaksCalleeSavedInputs(null), false);
});
