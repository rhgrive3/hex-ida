import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyIrV2UnkMaterialization,
  irV2SignatureLeaksCalleeSavedInputs,
  materializeIrV2UnkGlobals,
  postprocessWasmGeneralC,
  wasmDecompileArm64Function,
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

// REG-IRV2-SCALAR-ADRP-PREFIX: in lld's AArch64 ELF, ADRP's base can
// precede the mapped PT_LOAD; only the exact typed address is accessed.
test('a single exact linked scalar beyond the ADRP page prefix keeps its global identity', () => {
  const offset = 64 + 56;
  const addr = 0x220000 + offset; // PT_LOAD VA and file offset have the same page delta
  const payload = new Uint8Array(96);
  payload[0] = 17;
  payload.set(new TextEncoder().encode('\0g_counter\0'), 8);
  const view = new DataView(payload.buffer);
  view.setUint32(48, 1, true); // index 1, st_name
  view.setUint8(52, 0x11); // STB_GLOBAL | STT_OBJECT
  view.setUint16(54, 2, true); // .data
  view.setBigUint64(56, BigInt(addr), true);
  view.setBigUint64(64, 8n, true);
  const { buf } = buildMinimalElf64({
    payload,
    phdrs: [{ flags: 6, offset, vaddr: addr, filesz: 8, memsz: 8 }],
    shstrtab: '\0.shstrtab\0.data\0.strtab\0.symtab\0',
    shdrs: [
      {},
      { name: '.shstrtab', type: 3, isShstr: true },
      { name: '.data', type: 1, flags: 3, addr, offset, size: 8 },
      { name: '.strtab', type: 3, offset: offset + 8, size: 16 },
      { name: '.symtab', type: 2, offset: offset + 24, size: 48, entsize: 24, link: 3 },
    ],
  });
  new DataView(buf.buffer).setUint16(16, 2, true); // ET_EXEC
  const access = '*(uint64_t*)((uint8_t*)unk_220000 + 0x78)';
  const code = `#include <stdint.h>
extern unsigned char unk_220000[];
extern uint64_t combine_three();
int64_t use_three(uint64_t a1, uint64_t a2, uint64_t a3)
{
    uint64_t call_result;
    uint64_t stored;
    call_result = combine_three(a1, a2, a3);
    ${access} = call_result;
    stored = ${access};
    return stored + 9;
}
`;
  const out = materializeIrV2UnkGlobals(code, { fileBytes: buf, allowLinkedStorageDisplay: true });
  assert.equal(out.unresolvedUnkCount, 0);
  assert.equal(out.linkedStorageTypeUnproven, true);
  assert.match(out.text, /64-bit access at 0x220078; source type unknown/);
  assert.equal(materializeIrV2UnkGlobals(code, { fileBytes: buf }).text, code, 'raw/TU are opt-out by default');
  const dwarfGlobals = new Map([['220078', { name: 'g_counter', cType: 'double', byteSize: 8 }]]);
  assert.equal(materializeIrV2UnkGlobals(code, { fileBytes: buf, allowLinkedStorageDisplay: true, dwarfGlobals }).text, code,
    'do not overwrite a genuine source type with machine storage width');
  assert.equal(out.unresolvedRelocations, false);
  assert.equal(out.addedLines, 0, 'source mapping line numbering is unchanged');
  assert.match(out.text, /extern volatile uint64_t g_counter;/);
  assert.match(out.text, /call_result = combine_three\(a1, a2, a3\);\s*g_counter = call_result;\s*stored = g_counter;/);
  assert.doesNotMatch(out.text, /unk_220000|static.*g_counter/);

  // REG-DISPLAY-FOLD: the store takes the call and the return takes the load.
  const folded = code.replace('call_result = combine_three(a1, a2, a3);', '')
    .replace(`${access} = call_result;`, `${access} = combine_three(a1, a2, a3);`)
    .replace(`stored = ${access};`, '').replace('return stored + 9;', `return ${access} + 9;`);
  const foldedOut = materializeIrV2UnkGlobals(folded, { fileBytes: buf, allowLinkedStorageDisplay: true });
  assert.match(foldedOut.text, /g_counter = combine_three\(a1, a2, a3\);\s*return g_counter \+ 9;/);

  for (const unavailable of [
    ...['&%;', 'opaque(&%);', '++%;', '%[1];', '% = 1;', '% += 1;', '(&(%));']
      .map((use) => folded.replace(`return ${access} + 9;`, `return ${use.replace('%', access)}`)),
    code.replace('0x78', '0x80'), // outside the only named scalar
    code.replace('0x78', 'a1'),
    code.replace('return ', 'uint64_t g_counter = 0; return '), // name collision
    code.replace('return ', 'opaque(unk_220000); return '), // escapes the original page
    code.replace('(uint64_t*)', '(uint32_t*)'), // two distinct widths
    code.replace(`stored = ${access};`, `stored = ${access}[1];`),
    code.replace(`stored = ${access};`, `stored = &${access};`),
    code.replace(`stored = ${access};`, 'stored = 0;'), // no proved read
  ]) {
    const r = materializeIrV2UnkGlobals(unavailable, { fileBytes: buf, allowLinkedStorageDisplay: true });
    assert.ok(r.unresolvedUnkCount > 0);
    assert.equal(r.text, unavailable);
  }
  const duplicate = (dv, width) => {
    const shoff = Number(dv.getBigUint64(40, true));
    dv.setBigUint64(shoff + 4 * 64 + 32, 72n, true); // extend .symtab into reserved payload
    dv.setUint32(offset + 72, 1, true);
    dv.setUint8(offset + 76, 0x11);
    dv.setUint16(offset + 78, 2, true);
    dv.setBigUint64(offset + 80, BigInt(addr), true);
    dv.setBigUint64(offset + 88, BigInt(width), true);
  };
  for (const corrupt of [
    (dv) => duplicate(dv, 8), // duplicate is ambiguous (even same width)
    (dv) => duplicate(dv, 4), // conflicting object width
    (dv) => dv.setUint16(16, 1, true), // ET_REL
    (dv) => dv.setUint8(offset + 52, 1), // local object, cannot use extern
    (dv) => dv.setBigUint64(offset + 64, 4n, true), // partial object width
    (dv) => dv.setBigUint64(64 + 32, 4n, true), // access past file-backed bytes
    (dv) => dv.setUint32(Number(dv.getBigUint64(40, true)) + 4 * 64 + 4, 4, true), // SHT_RELA
  ]) {
    const mutated = new Uint8Array(buf);
    corrupt(new DataView(mutated.buffer));
    const r = materializeIrV2UnkGlobals(code, { fileBytes: mutated, allowLinkedStorageDisplay: true });
    assert.ok(r.unresolvedUnkCount > 0);
    assert.equal(r.text, code);
  }
});

test('REG-IR-V2-ELF-MASKED-RODATA-SIZE: exact static object backs both masked qword reads', () => {
  const fileStart = 64 + 2 * 56;
  const objectFileOffset = 0x108;
  const objectAddr = 0x1108n;
  const strtab = new TextEncoder().encode('\0names\0');
  const strtabFileOffset = 0x180, symtabFileOffset = 0x1a0;
  const expected = Uint8Array.of(0x40, 0x01, 0x20, 0, 0, 0, 0, 0, 0x48, 0x01, 0x20, 0, 0, 0, 0, 0);
  const fixture = ({ symbol = true, programType = 0, elfType = 2, machine = 183,
    roFlags = 2, shortFile = false, overlappingSymbol = false, relocType = 0 } = {}) => {
    const payload = new Uint8Array(0x200);
    payload.set(expected, objectFileOffset - fileStart);
    payload.set(strtab, strtabFileOffset - fileStart);
    const dv = new DataView(payload.buffer);
    const writeObject = (p, addr) => {
      dv.setUint32(p, 1, true);
      payload[p + 4] = 0x11; // STB_GLOBAL | STT_OBJECT
      dv.setUint16(p + 6, 2, true); // .rodata
      dv.setBigUint64(p + 8, addr, true);
      dv.setBigUint64(p + 16, 16n, true);
    };
    const sym = symtabFileOffset - fileStart + 24;
    writeObject(sym, objectAddr);
    if (overlappingSymbol) writeObject(sym + 24, objectAddr + 8n);
    const { buf } = buildMinimalElf64({
      phdrs: [
        { flags:4, offset:0, vaddr:0x1000, filesz:shortFile ? 0x110 : 0x200, memsz:0x200 },
        { type:programType },
      ],
      shstrtab:'\0.shstrtab\0.rodata\0.strtab\0.symtab\0.relr.dyn\0',
      shdrs:[
        { type:0 },
        { name:'.shstrtab', type:3, isShstr:true },
        { name:'.rodata', type:1, flags:roFlags, addr:objectAddr, offset:objectFileOffset, size:24 },
        { name:'.strtab', type:3, offset:strtabFileOffset, size:strtab.length },
        ...(symbol ? [{ name:'.symtab', type:2, offset:symtabFileOffset, size:overlappingSymbol ? 72 : 48, link:3, entsize:24 }] : []),
        ...(relocType ? [{ name:'.relr.dyn', type:relocType, offset:0x1f0, size:8, entsize:8 }] : []),
      ],
      payload,
    });
    const header = new DataView(buf.buffer);
    header.setUint16(16, elfType, true);
    header.setUint16(18, machine, true);
    return buf;
  };
  const expr = 'return *(uint64_t *)((uint64_t)unk_1000 + 264 + 8ULL * (a1 & 1));';
  const code = '#include <stdint.h>\nextern unsigned char unk_1000[];\nint64_t name_of(uint32_t a1)\n{\n    ' + expr + '\n}\n';
  const backing = (text) => /static (?:const )?uint8_t unk_1000\[(\d+)\] = \{([^}]*)\}/.exec(text);
  const out = materializeIrV2UnkGlobals(code, { fileBytes:fixture() });
  assert.equal(out.unresolvedUnkCount, 0);
  const [_, extent, data] = backing(out.text);
  assert.equal(Number(extent), 288);
  assert.ok(out.text.includes(expr), 'the original raw address/index expression is retained');
  const bytes = Uint8Array.from(data.match(/0x[0-9a-f]{2}/g), hex => Number(hex));
  assert.deepEqual(bytes.subarray(264, 280), expected, 'both static qwords retain their exact bytes');

  const printer = code.replace(expr, [
    'uint32_t v4;', 'uint64_t v11;', 'uint32_t sv_4;', 'sv_4 = a1;', 'v4 = sv_4;',
    'v11 = *(uint64_t*)((uint64_t)unk_1000 + 264 + ((uint64_t)(v4 & 1) << 3));', 'return v11;',
  ].join('\n    '));
  const printOut = materializeIrV2UnkGlobals(printer, { fileBytes:fixture() });
  assert.equal(backing(printOut.text)?.[1], '288');
  // REG-DISPLAY-FOLD: the index and the loaded word are printed in the return.
  const folded = code.replace(expr, ['uint32_t sv_4;', 'sv_4 = a1;',
    'return *(uint64_t*)((uint64_t)unk_1000 + 264 + ((uint64_t)(sv_4 & 1) << 3));'].join('\n    '));
  assert.equal(backing(materializeIrV2UnkGlobals(folded, { fileBytes:fixture() }).text)?.[1], '288');
  for (const altered of [
    folded.replace('sv_4 = a1;', 'sv_4 = a1 + 1;'),
    folded.replace('sv_4 & 1', 'a1 & 1'),
    folded.replace('sv_4 & 1', 'sv_4 & 3'),
    folded.replace('uint32_t sv_4;', 'uint64_t sv_4;'),
    printer.replace('v4 = sv_4;', 'v4 = a1;'),
    printer.replace('v4 = sv_4;', 'v4 = sv_4 + 1;'),
    printer.replace('uint32_t v4;', 'uint64_t v4;'),
    printer.replace('return v11;', 'return v4;'),
    printer.replace('v4 & 1', 'v4 & 3'),
  ]) {
    const rejected = materializeIrV2UnkGlobals(altered, { fileBytes:fixture() });
    assert.equal(backing(rejected.text), null);
    assert.ok(rejected.unresolvedUnkCount > 0);
  }

  for (const input of [code, printer]) {
    const stripped = materializeIrV2UnkGlobals(input, { fileBytes:fixture({ symbol:false }) });
    assert.equal(stripped.unresolvedUnkCount, 0);
    const [, length, contents] = backing(stripped.text);
    assert.ok(Number(length) >= 280);
    const raw = Uint8Array.from(contents.match(/0x[0-9a-f]{2}/g), hex => Number(hex));
    assert.deepEqual(raw.subarray(264, 280), expected);
  }
  // Unsupported cases must not materialize a short backing.
  for (const opts of [
    { programType:2 }, { programType:3 }, { programType:7 },
    { relocType:19 }, { elfType:3 }, { machine:62 }, { roFlags:0x802 }, { shortFile:true },
    { overlappingSymbol:true },
  ]) {
    const rejected = materializeIrV2UnkGlobals(code, { fileBytes:fixture(opts) });
    assert.equal(backing(rejected.text), null, JSON.stringify(opts));
    assert.ok(rejected.unresolvedUnkCount > 0);
  }
  for (const altered of [
    code.replace('a1 & 1', 'a1 & 3'),
    code.replace(' + 264 + ', ' + 0264 + '), // decimal-looking octal is not an exact offset
    code.replace('    return', '    if (a1) ' + expr + '\n    return'),
    code.replace('    return', '    if (a1) return (uint64_t)unk_1000;\n    return'),
  ]) {
    const rejected = materializeIrV2UnkGlobals(altered, { fileBytes:fixture() });
    assert.equal(backing(rejected.text), null);
    assert.ok(rejected.unresolvedUnkCount > 0);
  }
  const shadow = code.replace('uint32_t a1', 'uint32_t unk_1000').replace('a1 & 1', 'unk_1000 & 1');
  assert.equal(backing(materializeIrV2UnkGlobals(shadow, { fileBytes:fixture() }).text), null);
});

// REG-IR-LIVE-ELF-GLOBAL: another translation unit writes this address, as
// Embench N-body does before calling its verifier. File bytes are not a proxy.
test('linked ELF export reads other functions’ current globals but retains immutable constants', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const cc = [process.env.CC, 'cc', 'clang', 'gcc'].filter(Boolean).find(bin =>
    spawnSync(bin, ['--version']).status === 0);
  assert.ok(cc, 'C compiler required for cross-translation-unit storage test');
  const tmp = mkdtempSync(join(tmpdir(), 'hex-live-storage-'));
  t.after(() => rmSync(tmp, { recursive:true, force:true }));
  const offset = 64 + 2 * 56;
  const { buf } = buildMinimalElf64({ phdrs:[
    { flags:4, offset, vaddr:0x1000, filesz:64, memsz:64 },
    { flags:6, offset:offset + 64, vaddr:0x2000, filesz:64, memsz:128 },
  ], payload:new Uint8Array(128).fill(7) });
  const src = '#include <stdint.h>\nint reader(void) { return *(uint8_t *)(unk_2000 + 0) + *(uint8_t *)(unk_2000 + 127) + *(uint8_t *)(unk_1000 + 0); }';
  const out = materializeIrV2UnkGlobals(src, { fileBytes:buf, linkedImageStorage:true });
  assert.equal(out.unresolvedUnkCount, 0);
  assert.match(out.text, /static const uint8_t unk_1000\[/);
  const outside = materializeIrV2UnkGlobals(src.replace('+ 127)', '+ 128)'), { fileBytes:buf, linkedImageStorage:true });
  assert.ok(outside.unresolvedUnkCount > 0, 'first byte beyond mapped BSS cannot be claimed by the new alias');
  assert.doesNotMatch(outside.text, /__hex_live_/);
  const path = (n) => join(tmp, n);
  writeFileSync(path('reader.c'), out.text);
  writeFileSync(path('owner.c'), 'unsigned char live[128] __asm__("unk_2000") = {7};\n' +
    'extern int reader(void);\nint main(void) { if (reader()!=14) return 1; live[0]=42; live[127]=11; ' +
    'if (reader()!=60) return 2; live[0]=0; live[127]=0; return reader()!=7; }');
  const compiled = spawnSync(cc, ['-std=gnu11','-O2',path('reader.c'),path('owner.c'),'-o',path('test')], {encoding:'utf8'});
  assert.equal(compiled.status, 0, compiled.stderr);
  assert.equal(spawnSync(path('test')).status, 0, 'both writes and the original read-only byte must remain visible');
});

test('live ELF storage refuses thread-local templates, including stripped program headers', () => {
  const offset = 64 + 2 * 56;
  const { buf } = buildMinimalElf64({ phdrs:[
    { flags:6, offset, vaddr:0x4000, filesz:128, memsz:128 },
    { type:7, flags:4, offset, vaddr:0x4000, filesz:16, memsz:32 },
  ], payload:new Uint8Array(128) });
  const subject = (address) => materializeIrV2UnkGlobals(
    'uint8_t f(void) { return *(uint8_t *)(unk_' + address + ' + 0); }', {fileBytes:buf,linkedImageStorage:true});
  assert.ok(subject('401f').unresolvedUnkCount > 0);
  assert.doesNotMatch(subject('401f').text, /__hex_live_/);
  assert.equal(subject('4020').unresolvedUnkCount, 0);
  assert.match(subject('4020').text, /__hex_live_4020/);
});

// REG-IR-LIVE-RO-OBJECT: an escaped pointer does not say that all users read
// only the first 64 bytes. In Embench Huffbench memcmp needs the entire object.
test('linked static ELF preserves a proven read-only object passed to an external function', () => {
  function fixture({size=500, duplicate=false, mapped=500, type=2, aliases=false}={}) {
    const offset = 64 + 56, va = 0x1808, symbols = 536;
    const payload = new Uint8Array(symbols + 72);
    payload.fill(0x6d, 0, 500);
    payload[499] = 0xe7;
    payload.set(new TextEncoder().encode('\0expected\0other\0'), 512);
    const d = new DataView(payload.buffer);
    function object(off, name, address, length) {
      d.setUint32(off, name, true);
      d.setUint8(off + 4, 0x1); // STB_LOCAL | STT_OBJECT
      d.setUint16(off + 6, 2, true);
      d.setBigUint64(off + 8, BigInt(address), true);
      d.setBigUint64(off + 16, BigInt(length), true);
    }
    object(symbols + 24, 1, va, size);
    if (duplicate) object(symbols + 48, 10, va, 480);
    if (aliases) object(symbols + 48, 10, va + 300, 90);
    const {buf} = buildMinimalElf64({payload, phdrs:[{flags:4,offset,vaddr:va,filesz:mapped,memsz:mapped}],
      shstrtab:'\0.shstrtab\0.rodata\0.strtab\0.symtab\0',
      shdrs:[{}, {type:3,isShstr:true}, {name:'.rodata',type:1,flags:2,addr:va,offset,size:500},
        {name:'.strtab',type:3,offset:offset+512,size:16},
        {name:'.symtab',type:2,offset:offset+symbols,size:72,entsize:24,link:3}]});
    new DataView(buf.buffer).setUint16(16,type,true);
    return buf;
  }
  const src = 'extern unsigned char unk_1808[];\nextern int compare_bytes();\nint f(void) { return compare_bytes(unk_1808, 500); }';
  const result = (opts) => materializeIrV2UnkGlobals(src, {fileBytes:fixture(opts),linkedImageStorage:true});
  assert.match(result().text, /static const uint8_t __hex_unk_ro_1808\[508\]/);
  assert.match(result().text, /0xe7\s*\n?\s*\};/); // true last object byte, not zero padding
  for (const opts of [{size:501}, {mapped:499}, {duplicate:true}, {aliases:true}]) {
    const refused = result(opts);
    assert.ok(refused.unresolvedUnkCount > 0, JSON.stringify(opts));
    assert.equal(refused.text,src);
  }
  assert.doesNotMatch(result({type:3}).text,/\[508\]/); // no widening outside static ET_EXEC
});

// REG-ELF-BSS-OBJECT: reduced he-022-O2. The page starts in the PLT slots,
// .bss starts at +80, and the indexed store and return both refer to +96.
test('a linked ADRP store and return share the same live NOBITS object', async (t) => {
  const words = Uint32Array.of(0x90000108, 0x91018109, 0xb820d921, 0x91018100, 0xd65f03c0);
  const {buf} = buildMinimalElf64({
    payload: new Uint8Array(0x1050 - 176),
    phdrs: [{flags:5, filesz:0x200, memsz:0x200},
      {flags:6, vaddr:0x20000, offset:0x1000, filesz:0x50, memsz:0x460}],
    shstrtab:'\0.shstrtab\0.bss\0.strtab\0.symtab\0.rela.dyn\0',
    shdrs:[{}, {type:3, isShstr:true},
      {name:'.bss', type:8, flags:3, addr:0x20050, offset:0x1050, size:0x410},
      {name:'.strtab', type:3, offset:0x200, size:16},
      {name:'.symtab', type:2, offset:0x210, size:72, entsize:24, link:3},
      {name:'.rela.dyn', type:4, offset:0x180, size:24, entsize:24}],
  });
  buf.set(new Uint8Array(words.buffer), 0x100);
  buf.set(new TextEncoder().encode('\0out.1\0'), 0x200);
  const d = new DataView(buf.buffer);
  d.setBigUint64(0x180, 0x20000n, true);
  d.setBigUint64(0x188, 1027n, true);
  d.setBigUint64(0x190, 0x7777n, true);
  const object = 0x228;
  d.setUint32(object, 1, true);
  d.setUint8(object + 4, 1);
  d.setUint16(object + 6, 2, true);
  d.setBigUint64(object + 8, 0x20060n, true);
  d.setBigUint64(object + 16, 1024n, true);
  const run = fileBytes => wasmDecompileArm64Function({
    fileBytes, words, baseAddr:0x100n, funcName:'store_value', autoWasm:true, engineOnly:true,
  });
  const out = run(buf);
  assert.equal(out?.emitterId, 1);
  assert.match(out.pseudocode, /__hex_live_20060\[\] __asm__\("unk_20060"\)/);
  assert.doesNotMatch(out.pseudocode, /unk_20000|__hex_live_20000/);
  assert.match(out.pseudocode, /\*\(uint32_t\*\).*unk_20060.*<< 2.*= a2;/);
  assert.match(out.pseudocode, /return .*unk_20060;/);
  assert.equal(run(buf).pseudocode, out.pseudocode);
  const sh = Number(d.getBigUint64(40, true)) + 2 * 64;
  for (const [reason, change] of [
    ['different caller', b => { b[0x100] ^= 1; }],
    ['no object', b => { b[object + 4] = 0; }],
    ['crosses object', b => { new DataView(b.buffer).setBigUint64(object + 16, 3n, true); }],
    ['crosses mapping', b => { new DataView(b.buffer).setBigUint64(160, 0x45fn, true); }],
    ['overlapping symbol', b => { b.copyWithin(object + 24, object, object + 24); b[object + 32] += 4; }],
    ['TLS', b => { b[sh + 9] |= 4; }],
    ['read-only', b => { b[124] = 4; }],
    ['not zero-fill', b => { b[sh + 4] = 1; }],
    ['relocated tail', b => { new DataView(b.buffer).setBigUint64(0x180, 0x20458n, true); }],
  ]) {
    const bytes = buf.slice();
    change(bytes);
    assert.equal(run(bytes), null, reason);
  }
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tmp = mkdtempSync(join(tmpdir(), 'hex-bss-'));
  t.after(() => rmSync(tmp, {recursive:true, force:true}));
  writeFileSync(join(tmp, 'write.c'), out.pseudocode);
  writeFileSync(join(tmp, 'owner.c'), `#include <stdint.h>
    extern void *store_value(int32_t, uint32_t);
    uint32_t out[256] __asm__("unk_20060");
    int main(void) {
      if (out[0] || out[255] || store_value(255, 7) != out || out[255] != 7) return 1;
      out[1] = 9;
      return store_value(0, 12) != out || out[0] != 12 || out[1] != 9 || out[255] != 7;
    }`);
  const cc = spawnSync(process.env.CC || 'cc', ['-std=gnu11', '-O2', 'write.c', 'owner.c', '-o', 'check'],
    {cwd:tmp, encoding:'utf8'});
  assert.equal(cc.status, 0, cc.stderr);
  assert.equal(spawnSync(join(tmp, 'check')).status, 0);
});
