import test from 'node:test';
import { requireCCompilers } from '../tools/ci/c-compilers.mjs';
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
  function fixture({size=500, duplicate=false, mapped=500, type=2, aliases=false, stripped=false}={}) {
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
    if (stripped) new DataView(buf.buffer).setUint16(60, 3, true); // retain only .shstrtab and .rodata
    return buf;
  }
  const src = 'extern unsigned char unk_1808[];\nextern int compare_bytes();\nint f(void) { return compare_bytes(unk_1808, 500); }';
  const result = (opts) => materializeIrV2UnkGlobals(src, {fileBytes:fixture(opts),linkedImageStorage:true});
  assert.match(result().text, /static const uint8_t __hex_unk_ro_1808\[508\]/);
  assert.match(result().text, /0xe7\s*\n?\s*\};/); // true last object byte, not zero padding
  // #10321: an unnamed escape still needs the complete backing span.
  const stripped = result({stripped:true});
  assert.equal(stripped.unresolvedUnkCount, 0);
  assert.match(stripped.text, /static const uint8_t __hex_unk_ro_1808\[508\]/);
  assert.match(stripped.text, /0xe7\s*\n?\s*\};/);
  for (const opts of [{size:501}, {mapped:499}, {duplicate:true}, {aliases:true}, {stripped:true, mapped:499}]) {
    const refused = result(opts);
    assert.ok(refused.unresolvedUnkCount > 0, JSON.stringify(opts));
    assert.equal(refused.text,src);
  }
  assert.doesNotMatch(result({type:3}).text,/\[508\]/); // no widening outside static ET_EXEC
});

// REG-ELF-BSS-OBJECT: reduced he-022-O2. The page starts in the PLT slots,
// .bss starts at +80, and the indexed store and return both refer to +96.
function localBssFixture() {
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
  return { buf, words, object, d };
}

test('REG-ELF-BSS-COMMON: a standalone output buffer shares a live owner or starts zeroed', async (t) => {
  const { closePublicCOutputForTesting } = await import('../js/decompile-base.js');
  const { buildCTranslationUnit } = await import('../js/analysis/query/translation-unit.js');
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const {buf} = localBssFixture();
  const close = (options = {}, extra = [], globalEvidence = []) => closePublicCOutputForTesting({
    globalEvidence,
    lines:[
      {kind:'sig', indent:0, text:'uint8 *fill(uint32_t index)'},
      {kind:'ctrl', indent:0, text:'{'},
      ...[...extra, '((uint32_t *)(uintptr_t)(buffer))[index] = 13;', 'return buffer;']
        .map(text => ({kind:'stmt', indent:1, text})),
      {kind:'ctrl', indent:0, text:'}'},
    ],
    ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}]},
  }, {fileBytes:buf, ...options});
  const first = close();
  const code = first.pseudocode;
  const dir = mkdtempSync(join(tmpdir(), 'hex-bss-output-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = (name, src) => { const path = join(dir, name); writeFileSync(path, src); return path; };
  const write = file('fill.c', code);
  const other = file('other.c', code.replace('fill(', 'other('));
  const exe = join(dir, 'test');
  const cc = process.env.CC || 'cc';
  for (const live of [false,true]) {
    const harness = file('main.c', `
      unsigned char *fill(unsigned), *other(unsigned);
      ${live ? 'unsigned char shared[1024] __asm__("unk_20060") __attribute__((aligned(32))) = {71};' : ''}
      int main(void) {
        unsigned char *a = fill(1);
        if (a[0] != ${live ? '71 || a != shared' : '0'} || a[4] != 13 || a[1023] != 0) return 1;
        a[1023] = 88;
        return other(2) != a || a[8] != 13 || a[1023] != 88;
      }`);
    execFileSync(cc, ['-O2','-std=gnu11','-fno-common',write,other,harness,'-o',exe]);
    execFileSync(exe);
  }
  assert.equal(closePublicCOutputForTesting(first,{fileBytes:buf}).pseudocode, code);
  const unit = buildCTranslationUnit([first], {fileBytes:buf, imageZeroFillProvider:true});
  assert.ok(unit.imageZeroFillProvider.source, unit.source);
  assert.match(unit.source, /requires-live-image-storage/);
  assert.doesNotMatch(unit.source, /\.comm\b/);
  assert.match(code, /\.comm unk_20060,1024,32/);
  // Archives and DSOs do not necessarily preempt a common definition on lld.
  const owner = file('strong.c', 'unsigned char shared[1024] __asm__("unk_20060") __attribute__((aligned(32))) = {7};');
  const client = file('check.c', 'unsigned char *fill(unsigned); int main(void) { return fill(1)[0] != 7; }');
  const obj = join(dir,'strong.o');
  const archive = join(dir,'libowner.a');
  const shared = join(dir,'libowner.so');
  execFileSync(cc, ['-fPIC','-c',owner,'-o',obj]);
  execFileSync('ar', ['rcs',archive,obj]);
  execFileSync(cc, ['-shared',obj,'-o',shared]);
  const { spawnSync } = await import('node:child_process');
  const linkers = [[]];
  if (spawnSync('ld.lld',['--version']).status === 0) linkers.push(['-fuse-ld=lld']);
  for (const linker of linkers) for (const provider of [archive,shared]) {
    execFileSync(cc, [...linker,'-DHEX_EXTERNAL_BSS','-O2',write,client,provider,'-o',exe]);
    execFileSync(exe);
  }
  assert.match(code, /#ifndef HEX_EXTERNAL_BSS/);
  assert.doesNotMatch(unit.source, /HEX_EXTERNAL_BSS/);
  const forwarded = ['uint64 phi_1;', 'uint64 phi_2;', 'phi_1 = buffer;', 'phi_2 = phi_1;'];
  assert.match(close({}, [...forwarded, 'return phi_2;']).pseudocode, /\.comm unk_20060,1024,32/);
  assert.doesNotMatch(close({}, [...forwarded, 'if (phi_2[1]) return buffer;']).pseudocode, /\.comm\b/);
  assert.doesNotMatch(close({}, [...forwarded, 'consume(phi_2);']).pseudocode, /\.comm\b/);
  for (const extra of [
    ['phi_1 = buffer;', 'if (phi_1[0]) return phi_1;'],
    ['phi_1 = buffer;', 'phi_2 = phi_1 + 1;'],
    ['((uint32_t *)(uintptr_t)(buffer))[buffer] = 13;'],
  ]) assert.doesNotMatch(close({}, extra).pseudocode, /\.comm\b/);
  for (const result of [
    close({_engine:'js'}), close({fileBytes:null}), close({symbolSizeFor:() => 12}),
    close({}, ['if (buffer[0]) return buffer;']),
    close({}, [], [{name:'buffer',address:0x20060n,size:4,type:'int',provenance:'dwarf'}]),
  ]) assert.doesNotMatch(result.pseudocode, /\.comm\b/);
});

test('REG-ELF-LOCAL-BSS: a proven zero-fill extent still requires its live owner', async (t) => {
  const { closePublicCOutputForTesting } = await import('../js/decompile-base.js');
  const { buf, object } = localBssFixture();
  const result = (fileBytes, options = {}, extra = [], globalEvidence) => closePublicCOutputForTesting({
    globalEvidence,
    lines: [
      { kind:'sig', indent:0, text:'uint8 *get_bytes(void)' },
      { kind:'ctrl', indent:0, text:'{' },
      { kind:'stmt', indent:1, text:'return buffer;' },
      { kind:'ctrl', indent:0, text:'}' },
    ],
    ctx:{ renderedGlobalAddresses:[{ name:'buffer', address:0x20060n }, ...extra] },
  }, {fileBytes, ...options});
  const close = (...args) => result(...args).pseudocode;
  const external = /extern uint8 buffer\[\];/;
  assert.match(close(buf, {_engine:'js'}), external);
  assert.match(close(null), external);
  const first = result(buf, {autoWasm:true, engineOnly:true});
  const code = first.pseudocode;
  assert.equal(closePublicCOutputForTesting(first, { fileBytes:buf }).pseudocode, code);
  const incomplete = /extern uint8 buffer\[\] __asm__\("unk_20060"\); .*conflicting extent/;
  assert.match(close(buf, {symbolSizeFor:() => 16}), incomplete);
  assert.match(close(buf, {}, [{ name:'inside', address:0x20064n }]), incomplete);
  assert.match(code, /extern uint8 buffer\[1024\] __asm__\("unk_20060"\);/);
  assert.doesNotMatch(code, /static .*buffer/);
  const { buildCTranslationUnit } = await import('../js/analysis/query/translation-unit.js');
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'hex-live-bss-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const owner = join(dir, 'owner.c');
  writeFileSync(owner, `unsigned char actual[1024] __asm__("unk_20060");
static unsigned char *volatile reference = actual;
extern unsigned char *get_bytes(void);
int main(void) {
    reference[0] = 73;
    reference[1023] = 19;
    return get_bytes() != actual || get_bytes()[0] != 73 || get_bytes()[1023] != 19;
}`);
  const link = (source, harness = owner) => {
    const exe = join(dir, 'probe');
    execFileSync(process.env.CC || 'cc', ['-std=gnu11', '-O2', '-Wall', '-Werror', ...(harness ? [harness] : []), '-x', 'c', '-', '-o', exe], {input:source});
    execFileSync(exe);
  };
  link(code);
  for (const signature of [undefined, 'uint8 *get_bytes(void)']) {
    const other = { ...first, pseudocode:code.replace('get_bytes', 'also_get_bytes'), signature:undefined };
    const unit = buildCTranslationUnit([{ ...first, signature }, other]);
    assert.equal(unit.globals.length, 1);
    assert.equal(unit.globals[0].size, 1024);
    assert.equal(unit.source.split('__asm__("unk_20060")').length, 2);
    assert.ok(unit.functions.every(fn => !fn.syntaxOnly), unit.source);
    assert.match(unit.source, /requires-live-image-storage/);
    assert.deepEqual(unit.fallbackDeclarations, []);
    link(unit.source);
  }
  // REG-ELF-LIVE-EVIDENCE: DWARF supplies a compatible type, never
  // permission to bind the VA to a different object with the same C name.
  const dwarf = [{ name:'buffer', address:0x20060n, size:1024, type:'uint8_t[1024]', provenance:'dwarf' }];
  const typed = result(buf, {}, [], dwarf);
  const alternate = join(dir, 'alternate.c');
  writeFileSync(alternate, `unsigned char actual[1024] __asm__("unk_20060"), buffer[1024];
extern unsigned char *get_bytes(void);
int main(void) {
    buffer[0] = 29;
    actual[0] = 73;
    return get_bytes() != actual || get_bytes()[0] != 73;
}`);
  for (const globalEvidence of [typed.globalEvidence, dwarf]) {
    const unit = buildCTranslationUnit([{...typed, globalEvidence}]);
    assert.match(unit.source, /__asm__\("unk_20060"\)/);
    assert.match(unit.source, /requires-live-image-storage/);
    assert.ok(unit.globals[0].provenance.includes('dwarf'));
    link(unit.source, alternate);
  }
  const mismatch = buildCTranslationUnit([{...typed, globalEvidence:[{...dwarf[0], type:'uint8_t[10]', size:10}]}]);
  assert.match(mismatch.source, /conflicting-live-storage-extent/);
  assert.equal(mismatch.functions[0].syntaxOnly, false);
  const inner = wasmDecompileArm64Function({
    words:Uint32Array.of(0x100ffb20, 0x39400000, 0xd65f03c0), // ADR x0,0x20064, LDRB w0,[x0], RET
    baseAddr:0x100n, funcName:'read_inner', fileBytes:buf,
  });
  assert.match(inner.pseudocode, /__hex_live_20064/);
  const crossing = { ...inner, pseudocode:inner.pseudocode.replaceAll('20064', '2045f').replace('uint8_t*', 'uint32_t*') };
  const border = buildCTranslationUnit([typed, crossing]);
  assert.match(border.source, /__asm__\("unk_2045f"\)/);
  assert.ok(border.functions.every(f => !f.syntaxOnly));
  const scalar = {pseudocode:'uint32_t read_word(void)\n{\n    return global_20064;\n}',
    ctx:{renderedGlobals:[{name:'global_20064', address:0x20064n, size:4}]}};
  for (const fn of [inner, scalar]) {
    const pair = buildCTranslationUnit([typed, fn]);
    assert.ok(pair.functions.every(f => !f.syntaxOnly), pair.source);
    assert.doesNotMatch(pair.source, /__asm__\("unk_20064"\)/);
    assert.match(pair.source, /buffer \+ (?:0x)?4/);
    const second = pair.functions.find(f => f.name !== 'get_bytes').name;
    link(pair.source + `\nunsigned char owner[1024] __asm__("unk_20060");
int main(void) { owner[4] = 51; return ${second}() != 51; }\n`, null);
  }
  // REG-ELF-LIVE-BOUNDS: a stale 2048-byte symbol view cannot
  // license a word load at the last byte of a 1024-byte live array.
  const wide = fileBytes => closePublicCOutputForTesting({
    lines:[
      {kind:'sig', indent:0, text:'uint32_t read_edge(uint8 a)'},
      {kind:'ctrl', indent:0, text:'{'},
      {kind:'stmt', indent:1, text:'buffer[0] = a;'},
      {kind:'stmt', indent:1, text:'return global_2045F;'},
      {kind:'ctrl', indent:0, text:'}'}],
    ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}],
      renderedGlobals:[{name:'global_2045F', address:0x2045fn, size:4}]},
  }, {fileBytes, symbolSizeFor:a => a === 0x20060n ? 2048 : undefined});
  const stale = wide(null);
  assert.match(stale.pseudocode, /buffer \+ 0x3FF/);
  const checked = wide(buf);
  assert.doesNotMatch(checked.pseudocode, /buffer \+ 0x3FF/);
  assert.match(checked.pseudocode, /__asm__\("unk_2045f"\)/);
  assert.equal(closePublicCOutputForTesting(checked, {fileBytes:buf}).pseudocode, checked.pseudocode);
  // REG-ELF-LIVE-IDENTITY: the provider exports an unrelated object
  // with the recovered C name. Only the VA identifies the original.
  const provider = join(dir, 'mapping.c');
  writeFileSync(provider, `#include <stdint.h>
unsigned char mapping[1027] = {[1023] = 19};
unsigned char buffer[1024] = {13};
__asm__(".global unk_20060\\n.set unk_20060, mapping\\n.global unk_2045f\\n.set unk_2045f, mapping + 1023");
uint32_t read_edge(uint8_t);
int main(void) { return read_edge(7) != 19 || mapping[0] != 7 || buffer[0] != 13; }\n`);
  link(checked.pseudocode, provider);
  assert.match(checked.pseudocode, /buffer\[\] __asm__\("unk_20060"\)/);
  for (const inputs of [[first, stale], [first, checked], [checked], [checked, first]]) {
    const unit = buildCTranslationUnit(inputs);
    assert.ok(unit.functions.every(f => !f.syntaxOnly), unit.source);
    assert.doesNotMatch(unit.source, /buffer \+ 0x3FF/);
    assert.match(unit.source, /__asm__\("unk_2045f"\)/);
    assert.match(unit.source, /live-storage-access-outside-proven-extent/);
    assert.match(unit.source, /__asm__\("unk_20060"\)/);
    assert.match(unit.source, /requires-live-image-storage/);
    if (inputs.includes(checked)) {
      assert.equal(unit.completeness, 'partial');
      assert.match(unit.source, /conflicting-live-storage-extent/);
      assert.match(unit.source, /buffer\[\] __asm__\("unk_20060"\)/);
    }
    link(unit.source, provider);
  }
  // REG-ELF-DISPUTED-INTERIOR: a disputed extent cannot turn an
  // observed address into either an unrelated C symbol or private zero.
  const disputed = result(buf, {symbolSizeFor:() => 16});
  const disputedGetter = {...disputed, signature:undefined,
    pseudocode:disputed.pseudocode.replace('get_bytes', 'get_disputed')};
  const typedScalar = {...scalar, globalEvidence:[
    {name:'global_20064', address:0x20064n, size:4, type:'uint32_t', provenance:'dwarf'}]};
  const interiorProvider = join(dir, 'interior.c');
  writeFileSync(interiorProvider, `#include <stdint.h>
unsigned char bytes[1024] = {[4] = 73, [32] = 85};
uint32_t global_20064 = 29, global_20080 = 31;
__asm__(".global unk_20060\\n.set unk_20060, bytes\\n.global unk_20064\\n.set unk_20064, bytes + 4\\n.global unk_20080\\n.set unk_20080, bytes + 32");
uint32_t read_word(void);
int main(void) { return read_word() != 73 || bytes[4] != 73 || global_20064 != 29; }\n`);
  for (const inputs of [[first, disputedGetter, typedScalar], [scalar, disputedGetter, first], [disputedGetter, typedScalar]]) {
    const unit = buildCTranslationUnit(inputs);
    assert.ok(unit.functions.every(f => !f.syntaxOnly), unit.source);
    link(unit.source, interiorProvider);
    assert.match(unit.source, /__asm__\("unk_20064"\)/);
    assert.doesNotMatch(unit.source, /buffer \+ 0x4\b/);
    assert.match(unit.source, /conflicting-live-storage-extent/);
    assert.ok(unit.unresolved.some(r => r.address === '0x20064'), unit.source);
  }
  const directInterior = (offset, size, label = null, width = 4) => {
    const address = 0x20060n + BigInt(offset);
    const name = label ?? `global_${address.toString(16).toUpperCase()}`;
    return closePublicCOutputForTesting({
      lines:[
        {kind:'sig', indent:0, text:'uint32_t interior(uint8 a)'},
        {kind:'ctrl', indent:0, text:'{'},
        {kind:'stmt', indent:1, text:'buffer[0] = a;'},
        {kind:'stmt', indent:1, text:`return ${name};`},
        {kind:'ctrl', indent:0, text:'}'}],
      ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}],
        renderedGlobals:[{name, address, size:width}]},
    }, {fileBytes:buf, symbolSizeFor:a => a === 0x20060n ? size : undefined});
  };
  const cached = directInterior(4, 1024);
  assert.match(cached.pseudocode, /buffer \+ 0x4\b/);
  for (const [offset, expected, va] of [[4, 73, '20064'], [32, 85, '20080']]) {
    const reader = directInterior(offset, 16);
    const unit = buildCTranslationUnit([reader]);
    assert.ok(unit.functions.every(f => !f.syntaxOnly), unit.source);
    assert.match(unit.source, /conflicting-live-storage-extent/);
    for (const source of [reader.pseudocode, unit.source]) {
      assert.ok(source.includes(`__asm__("unk_${va}")`), source);
      assert.doesNotMatch(source, /static .*global_200|buffer \+ 0x/);
      link(source + `\nextern unsigned char bytes[];\nuint32_t read_word(void) { return interior(7) == ${expected} && bytes[0] == 7 ? 73 : 0; }\n`, interiorProvider);
    }
  }
  const namedInside = directInterior(4, 16, 'inner_value');
  const untypedInside = directInterior(32, 16, null, null);
  for (const [candidate, va] of [[namedInside, '20064'], [untypedInside, '20080']]) {
    const unit = buildCTranslationUnit([candidate]);
    assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
    assert.equal(unit.completeness, 'partial');
    if (candidate === untypedInside) assert.match(unit.source, /unverified-live-access-width/);
    for (const source of [candidate.pseudocode, unit.source]) {
      assert.ok(source.includes(`__asm__("unk_${va}")`), source);
      assert.doesNotMatch(source, /static .*global_200|buffer \+ 0x/);
      const expected = candidate === namedInside ? 73 : 85;
      link(source + `\nextern unsigned char bytes[];\nuint32_t read_word(void) { return interior(7) == ${expected} && bytes[0] == 7 ? 73 : 0; }\n`, interiorProvider);
    }
  }
  const mixed = buildCTranslationUnit([cached, disputedGetter]);
  assert.ok(mixed.functions.every(f => !f.syntaxOnly), mixed.source);
  assert.match(mixed.source, /__asm__\("unk_20064"\)/);
  assert.doesNotMatch(mixed.source, /buffer \+ 0x4\b/);
  // REG-ELF-OVERLAP-EFFECTS: real linker aliases must remain visible
  // to the optimizer. A byte write changes the next word load only
  // when it hits that word. Exercise a different offset and data too.
  const effectsProvider = join(dir, 'effects.c');
  writeFileSync(effectsProvider, `#include <stdint.h>
unsigned char image[1024] = {[12] = 37, [13] = 1};
__asm__(".global unk_20060\\n.set unk_20060, image\\n.global unk_2006c\\n.set unk_2006c, image + 12");
uint32_t probe(uint8_t a, uint8_t index);
int main(void) {
    if (probe(94, 12) != 57 || image[12] != 94) return 1;
    if (probe(35, 13) != (34u << 8) || image[13] != 35) return 2;
    return probe(80, 20) != 0 || image[20] != 80;
}\n`);
  for (const [name, size] of [['inner_value', 16], ['global_2006C', 16], ['global_2006C', 1024]]) {
    const reader = closePublicCOutputForTesting({
      lines:[
        {kind:'sig', indent:0, text:'uint32_t probe(uint8 a, uint8 index)'},
        {kind:'ctrl', indent:0, text:'{'},
        {kind:'stmt', indent:1, text:`uint32_t before = ${name};`},
        {kind:'stmt', indent:1, text:'buffer[index] = a;'},
        {kind:'stmt', indent:1, text:`return ${name} - before;`},
        {kind:'ctrl', indent:0, text:'}'}],
      ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}],
        renderedGlobals:[{name, address:0x2006cn, size:4}]},
    }, {fileBytes:buf, symbolSizeFor:a => a === 0x20060n ? size : undefined});
    const unit = buildCTranslationUnit([reader]);
    assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
    for (const source of [reader.pseudocode, unit.source]) {
      assert.ok(source.includes(`return ${name} - before;`), source);
      // REG-ELF-LTO-OVERLAP: opaque, tied address and memory clobber
      // for each disputed import only. The exact owner stays direct.
      const barriers = source.match(/__asm__ __volatile__\("" : "\+r"\(__hex_live_ptr_\w+\) : : "memory"\)/g) || [];
      if (size === 16) {
        assert.match(source, /__asm__\("unk_2006c"\)/);
        assert.equal(barriers.length, 2, source);
      } else {
        assert.doesNotMatch(source, /__asm__\("unk_2006c"\)/);
        assert.equal(barriers.length, 0, source);
      }
      link(source, effectsProvider);
    }
  }
  // REG-ELF-EXACT-EDGE: an independently imported word can overlap
  // a verified array without fitting inside it. The last word wholly
  // inside the same array must still use the ordinary direct alias.
  for (const offset of [1023, 1020]) {
    const address = 0x20060n + BigInt(offset);
    const name = `global_${address.toString(16).toUpperCase()}`;
    const reader = closePublicCOutputForTesting({
      lines:[
        {kind:'sig', indent:0, text:'uint32_t probe(uint8 a)'},
        {kind:'ctrl', indent:0, text:'{'},
        {kind:'stmt', indent:1, text:`uint32_t before = ${name};`},
        {kind:'stmt', indent:1, text:`buffer[${offset}] = a;`},
        {kind:'stmt', indent:1, text:`return ${name} - before;`},
        {kind:'ctrl', indent:0, text:'}'}],
      ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}],
        renderedGlobals:[{name, address, size:4}]},
    }, {fileBytes:buf});
    const unit = buildCTranslationUnit([reader]);
    assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
    const edgeProvider = join(dir, 'edge.c');
    writeFileSync(edgeProvider, `#include <stdint.h>
unsigned char image[1027] = {[${offset}] = 73};
__asm__(".global unk_20060\\n.set unk_20060, image\\n.global unk_2045f\\n.set unk_2045f, image + 1023");
uint32_t probe(uint8_t);
int main(void) { return probe(80) != 7 || image[${offset}] != 80; }\n`);
    for (const source of [reader.pseudocode, unit.source]) {
      assert.match(source, /buffer\[1024\] __asm__\("unk_20060"\)/);
      link(source, edgeProvider);
      if (offset === 1023) {
        assert.match(source, /__asm__\("unk_2045f"\)/);
        assert.doesNotMatch(source, /buffer \+ 0x3FF/);
        assert.equal((source.match(/"\+r"\(__hex_live_ptr_/g) || []).length, 2, source);
      } else {
        assert.match(source, /buffer \+ 0x3FC/);
        assert.doesNotMatch(source, /__hex_live_ptr_|__asm__\("unk_2045c"\)/);
      }
    }
  }
  // REG-ELF-LEADING-EDGE: the first byte lies outside the local array.
  // A linked word ending exactly at the base must remain independent.
  for (const distance of [1, 3, 4, 5]) {
    const address = 0x20060n - BigInt(distance);
    const name = `global_${address.toString(16).toUpperCase()}`;
    const reader = closePublicCOutputForTesting({
      lines:[
        {kind:'sig', indent:0, text:'uint32_t probe(uint8 a)'},
        {kind:'ctrl', indent:0, text:'{'},
        {kind:'stmt', indent:1, text:`uint32_t before = ${name};`},
        {kind:'stmt', indent:1, text:'buffer[0] = a;'},
        {kind:'stmt', indent:1, text:`return ${name} - before;`},
        {kind:'ctrl', indent:0, text:'}'}],
      ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}],
        renderedGlobals:[{name, address, size:4}]},
    }, {fileBytes:buf});
    if (distance >= 4) {
      assert.doesNotMatch(reader.pseudocode, /__hex_live_ptr_|__hex_live_access_/);
      continue;
    }
    const edge = join(dir, 'leading-edge.c');
    writeFileSync(edge, `#include <stdint.h>
unsigned char image[1032] = {[8] = 73};
__asm__(".global unk_20060\\n.set unk_20060, image + 8\\n.global unk_${address.toString(16)}\\n.set unk_${address.toString(16)}, image + ${8-distance}");
uint32_t probe(uint8_t);
int main(void) { return probe(80) != (7u << ${distance * 8}) || image[8] != 80; }\n`);
    const unit = buildCTranslationUnit([reader]);
    for (const source of [reader.pseudocode, unit.source]) {
      assert.equal((source.match(/"\+r"\(__hex_live_ptr_/g) || []).length, 2, source);
      link(source, edge);
    }
    assert.equal(unit.functions[0].syntaxOnly, false);
  }
  // REG-ELF-OVERLAP-WIDTH: reverse the write order. Distinct C names
  // can denote the same bytes, even at offset zero or in a second TU input.
  for (const [name, distance, size] of [
    ['global_20060', 0, 4], ['head_val', 0, 4], ['leading', 1, 4],
    ['global_2005F', 1, null], ['global_20058', 8, 16],
    ['global_20068', -8, 16], // Separate import wholly inside a known array.
  ]) {
    const index = Math.max(0, -distance);
    const address = 0x20060n - BigInt(distance);
    const type = size === 16 ? 'uint128' : 'uint32_t';
    const reader = closePublicCOutputForTesting({
      lines:[
        {kind:'sig', indent:0, text:'uint32_t probe(uint32_t a)'},
        {kind:'ctrl', indent:0, text:'{'},
        {kind:'stmt', indent:1, text:`uint8 before = buffer[${index}];`},
        {kind:'stmt', indent:1, text:`${name} = (${type})a << ${Math.max(0, distance) * 8};`},
        {kind:'stmt', indent:1, text:`return (uint32_t)(buffer[${index}] - before);`},
        {kind:'ctrl', indent:0, text:'}'}],
      ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}],
        renderedGlobals:[{name, address, size, ...(size == null ? {mixedSize:true, maxSize:4} : {})}]},
    }, {fileBytes:buf, ...(distance ? {} : {symbolSizeFor:() => 16})});
    const edge = join(dir, 'reverse.c');
    const base = address.toString(16);
    writeFileSync(edge, `#include <stdint.h>
unsigned char image[1032] = {[${8+index}] = 73};
__asm__(".global unk_20060\\n.set unk_20060, image + 8");
${distance ? `__asm__(".global unk_${base}\\n.set unk_${base}, image + ${8-distance}");` : ''}
uint32_t probe(uint32_t);
int main(void) { return probe(80) != 7 || image[${8+index}] != 80; }\n`);
    assert.equal((reader.pseudocode.match(/"\+r"\(__hex_live_ptr_/g) || []).length, 2, reader.pseudocode);
    link(reader.pseudocode, edge);
    const unit = buildCTranslationUnit([reader]);
    if (name !== 'head_val') {
      assert.equal(unit.functions[0].syntaxOnly, false, unit.source);
      link(unit.source, edge);
    }
  }
  const crossReader = closePublicCOutputForTesting({
    lines:[
      {kind:'sig', indent:0, text:'uint32_t read_edge(void)'},
      {kind:'ctrl', indent:0, text:'{'},
      {kind:'stmt', indent:1, text:'return global_2005F;'},
      {kind:'ctrl', indent:0, text:'}'}],
    ctx:{renderedGlobals:[{name:'global_2005F', address:0x2005fn, size:4}]},
  }, {fileBytes:buf});
  const crossOwner = join(dir, 'cross-owner.c');
  writeFileSync(crossOwner, `#include <stdint.h>
unsigned char image[1032];
__asm__(".global unk_20060\\n.set unk_20060, image + 8\\n.global unk_2005f\\n.set unk_2005f, image + 7");
uint32_t read_edge(void);
unsigned char *get_bytes(void);
int main(void) { get_bytes()[0] = 73; return read_edge() != (73u << 8); }\n`);
  for (const inputs of [[first, crossReader], [crossReader, first]]) {
    const unit = buildCTranslationUnit(inputs);
    assert.ok(unit.functions.every(fn => !fn.syntaxOnly), unit.source);
    assert.equal((unit.source.match(/"\+r"\(__hex_live_ptr_/g) || []).length, 2, unit.source);
    link(unit.source, crossOwner);
  }
  // REG-ELF-ORPHAN-INTERIOR: the owner is a renderer candidate but
  // not referenced. Its import need not survive to attest to this VA.
  const orphan = closePublicCOutputForTesting({
    lines:[
      {kind:'sig', indent:0, text:'uint8 *probe(void)'},
      {kind:'ctrl', indent:0, text:'{'},
      {kind:'stmt', indent:1, text:'return inside;'},
      {kind:'ctrl', indent:0, text:'}'}],
    ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}, {name:'inside', address:0x2006cn}]},
  }, {fileBytes:buf});
  const orphanUnit = buildCTranslationUnit([orphan]);
  assert.equal(orphanUnit.functions[0].syntaxOnly, false);
  const orphanProvider = join(dir, 'orphan.c');
  writeFileSync(orphanProvider, `unsigned char image[1024], inside[4];
__asm__(".global unk_2006c\\n.set unk_2006c, image + 12");
unsigned char *probe(void);
int main(void) { return probe() != image + 12 || probe() == inside; }\n`);
  for (const source of [orphan.pseudocode, orphanUnit.source]) {
    link(source, orphanProvider);
    assert.match(source, /inside\[\] __asm__\("unk_2006c"\)/);
    assert.doesNotMatch(source, /__asm__\("unk_20060"\)/);
  }
  assert.equal(orphanUnit.completeness, 'partial');
  assert.equal(orphanUnit.globals.find(g => g.name === 'inside').size, null);
  assert.match(orphanUnit.source, /requires-live-image-storage/);
  const mixedOrphan = buildCTranslationUnit([first, orphan]);
  assert.ok(mixedOrphan.functions.every(f => !f.syntaxOnly), mixedOrphan.source);
  assert.match(mixedOrphan.source, /inside\[\] __asm__\("unk_2006c"\)/);
  const orphanScalar = closePublicCOutputForTesting({
    lines:[
      {kind:'sig', indent:0, text:'uint32_t read_word(void)'},
      {kind:'ctrl', indent:0, text:'{'},
      {kind:'stmt', indent:1, text:'return inner_value;'},
      {kind:'ctrl', indent:0, text:'}'}],
    ctx:{renderedGlobalAddresses:[{name:'buffer', address:0x20060n}],
      renderedGlobals:[{name:'inner_value', address:0x20064n, size:4}]},
  }, {fileBytes:buf});
  const scalarUnit = buildCTranslationUnit([orphanScalar]);
  assert.equal(scalarUnit.functions[0].syntaxOnly, false);
  assert.equal(scalarUnit.completeness, 'partial');
  for (const source of [orphanScalar.pseudocode, scalarUnit.source]) {
    assert.match(source, /__asm__\("unk_20064"\)/);
    assert.doesNotMatch(source, /__asm__\("unk_20060"\)/);
    link(source, interiorProvider);
  }
  assert.match(close(buf, {}, [{ name:'second', address:0x20060n }]), incomplete);
  for (const change of [
    b => { b[object + 4] = 17; }, // nonlocal
    b => { b[object + 4] = 33; }, // weak
    b => { b[152] = 0x61; }, // initialized
    b => { b[object + 16] = 1; }, // exceeds segment
    b => { new DataView(b.buffer).setBigUint64(0x180, 0x20064n, true); }, // relocated
  ]) {
    const bytes = buf.slice();
    change(bytes);
    assert.match(close(bytes), external);
  }
});

test('REG-ELF-IMAGE-OWNER: link once for all cold BSS consumers, reject incomplete spans', async (t) => {
  const { closePublicCOutputForTesting } = await import('../js/decompile-base.js');
  const { buildCTranslationUnit } = await import('../js/analysis/query/translation-unit.js');
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { buf, object, d } = localBssFixture();
  const getter = (fileBytes, name, address, options = {}) => closePublicCOutputForTesting({
    lines:[
      { kind:'sig', indent:0, text:`uint8 *${name}(void)` },
      { kind:'ctrl', indent:0, text:'{' },
      { kind:'stmt', indent:1, text:`return arr_${name};` },
      { kind:'ctrl', indent:0, text:'}' },
    ],
    ctx:{renderedGlobalAddresses:[{name:`arr_${name}`, address}]},
  }, {fileBytes, ...options});
  const first = getter(buf, 'first', 0x20060n);
  const pack = (list, opts = {}) => buildCTranslationUnit(list,
    {fileBytes:buf, imageZeroFillProvider:true, ...opts});
  const original = buildCTranslationUnit([first]);
  assert.equal(original.imageZeroFillProvider, undefined);
  const single = pack([first], {engineOnly:true});
  assert.equal(single.source, original.source);
  assert.equal(single.completeness, 'partial');
  assert.deepEqual(single.unresolved, original.unresolved);
  assert.ok(single.imageZeroFillProvider?.source);
  assert.deepEqual(single.imageZeroFillProvider.objects, [
    {address:'0x20060', size:1024, symbol:'unk_20060', provenance:'elf-local-live-binding'},
  ]);
  const refuse = unit => {
    assert.equal(unit.imageZeroFillProvider.source, null);
    assert.ok(unit.imageZeroFillProvider.reason);
    assert.deepEqual(unit.imageZeroFillProvider.objects, []);
  };
  // REG-ELF-IMAGE-LINK: an unresolved call to unk_20060 can link
  // successfully to the provider's data. A definition collides at link.
  const defined = {pseudocode:'int unk_20060(void)\n{\n    return 17;\n}'};
  const called = {pseudocode:'int call_import(void)\n{\n    return (int)unk_20060();\n}'};
  const declared = {...called, ir:{instructions:[
    {op:'call', name:'unk_20060', prototype:{returnType:'int', args:[]}},
  ]}};
  const aliased = {pseudocode:`#ifndef __hex_helper_bit_extract_defined
#define __hex_helper_bit_extract_defined
static inline uint64_t bit_extract(void) { extern uint64_t other(void) __asm__("unk_20060"); return other(); }
#endif
uint64_t via_helper(void)
{
    return bit_extract();
}`};
  const splitLabel = {pseudocode:aliased.pseudocode.replace('"unk_20060"', '"unk_" "20060"')};
  for (const consumer of [defined, called, declared, aliased, splitLabel]) {
    const unit = pack([first, consumer]);
    assert.ok(unit.functions.every(f => !f.syntaxOnly), unit.source);
    assert.equal(unit.source, buildCTranslationUnit([first, consumer]).source);
    assert.equal(unit.imageZeroFillProvider.reason, 'conflicting-zero-fill-symbol', unit.source);
    refuse(unit);
  }
  const distinctLabel = {pseudocode:aliased.pseudocode.replace('"unk_20060"', '"unk_20061"')};
  assert.deepEqual(pack([first, distinctLabel]).imageZeroFillProvider, single.imageZeroFillProvider);
  const harmless = {pseudocode:'int unk_200601(void)\n{\n    /* unk_20060() */ return "unk_20060"[0];\n}'};
  assert.deepEqual(pack([first, harmless]).imageZeroFillProvider, single.imageZeroFillProvider);

  // REG-ELF-IMAGE-VIEW: a resolved, width-checked scalar is a view
  // onto the same allocation. A separate object claim must still veto it.
  const word = {name:'global_20064', address:0x20064n, size:4, type:'uint32_t'};
  const reader = {pseudocode:'uint32_t read_inside(void)\n{\n    return global_20064;\n}',
    ctx:{renderedGlobals:[word]}, globalEvidence:[word]};
  const view = pack([first, reader]);
  assert.ok(view.functions.every(f => !f.syntaxOnly));
  assert.match(view.source, /arr_first \+ 0x4/);
  assert.deepEqual(view.imageZeroFillProvider, single.imageZeroFillProvider);
  for (const other of [{...word, size:8}, {...word, type:'int32_t'}, {...word, name:'other'},
      {...word, provenance:'dwarf'}, {...word, address:0x50000n}, {...word, address:null, size:8}]) {
    refuse(pack([first, {...reader, globalEvidence:[word, other]}]));
  }
  refuse(pack([{...first, globalEvidence:[word]}, reader]));
  // A second witness can be hidden by the normal first-match display
  // precedence. It must still veto storage generation in both APIs.
  const ok = {name:'arr_first', address:0x20060n, type:'uint8_t[1024]', size:1024, provenance:'dwarf'};
  const bad = {...ok, size:12, type:'uint8_t[12]'};
  const { AnalysisQueryAPI, createAppAnalysisQueryAdapter } = await import('../js/analysis/query/index.js');
  const project = async (evidence, file = buf, options = {}, extra = null) => {
    const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter({
      store:{get:() => null},
      backend:{binaryId:'verified-cold-image', gen:1, file},
      async analyzeFunction(address) {
        if (extra && BigInt(address) === 0x408n) return {startAddr:0x408n, decompiler:{...extra, objcSyntax:'c'}};
        return {startAddr:0x100n, globalEvidence:[ok],
          decompiler:{...first, objcSyntax:'c', globalEvidence:[evidence]}};
      },
    }));
    const snapshot = await api.snapshot();
    const result = await api.translationUnit(snapshot, extra ? [0x100n,0x408n] : [0x100n], {imageZeroFillProvider:true, ...options});
    assert.equal(result.status.completeness, 'partial');
    return result.value;
  };
  assert.deepEqual((await project(ok)).imageZeroFillProvider, single.imageZeroFillProvider);
  for (const extra of [defined, called]) {
    const published = await project(ok, buf, {}, extra);
    assert.equal(published.imageZeroFillProvider.reason, 'conflicting-zero-fill-symbol');
    assert.ok(published.functions.every(f => !f.syntaxOnly));
  }
  refuse(await project(bad));
  refuse(pack([{...first, globalEvidence:[ok, bad]}]));
  refuse(pack([{...first, globalEvidence:[{...ok, address:0x21000n}]}]));
  refuse(pack([{...first, ctx:{...first.ctx, liveGlobalBindings:[
    {...first.ctx.liveGlobalBindings[0], provenance:'dwarf'},
  ]}}]));
  refuse(pack([first], {fileBytes:null}));
  refuse(pack([first], {_engine:'js'}));
  refuse(pack([{...first, ctx:{...first.ctx,liveGlobalBindings:[]}}]));
  refuse(pack([getter(buf, 'first', 0x20060n, {symbolSizeFor:() => 16})]));
  refuse(pack([{...first, globalEvidence:[
    {name:'arr_first', address:0x20060n, size:12, type:'uint8_t[12]', provenance:'dwarf'},
  ]}]));
  const relocated = buf.slice();
  new DataView(relocated.buffer).setBigUint64(0x180, 0x20458n, true);
  refuse(pack([first], {fileBytes:relocated}));
  refuse(await project(ok, relocated, {fileBytes:buf}));
  refuse(pack([{...first, globalEvidence:[ok, {address:0x2005fn, size:2}]}]));
  const crossing = {pseudocode:'uint32_t read_tail(void)\n{\n    return global_2045F;\n}',
    ctx:{renderedGlobals:[{name:'global_2045F', address:0x2045fn, size:4}]}};
  refuse(pack([first, crossing]));

  // Split the same image into two adjacent local objects. Verify address
  // order, byte identity across separately compiled users and strong linkage.
  buf.copyWithin(object + 24, object, object + 24);
  buf.set(new TextEncoder().encode('next\0'), 0x208);
  d.setUint32(object + 24, 8, true);
  d.setBigUint64(object + 32, 0x20260n, true);
  d.setBigUint64(object + 40, 512n, true);
  d.setBigUint64(object + 16, 511n, true);
  refuse(pack([first])); // stale 1024-byte witness
  const right = getter(buf, 'right', 0x20260n);
  refuse(pack([getter(buf, 'left', 0x20060n), right])); // unowned hole
  d.setBigUint64(object + 16, 512n, true);
  const left = getter(buf, 'left', 0x20060n);
  const second = {...left, pseudocode:left.pseudocode.replace('left(void)', 'again(void)')};
  const together = pack([right, left, second]);
  const provider = together.imageZeroFillProvider;
  assert.ok(provider.source, JSON.stringify(together.unresolved));
  assert.deepEqual(provider.objects.map(o => o.size), [512,512]);
  assert.equal(provider.source, pack([left,right]).imageZeroFillProvider.source);
  assert.ok(together.functions.every(f => !f.syntaxOnly));
  const dir = mkdtempSync(join(tmpdir(), 'hex-cold-image-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = (name, text) => { const path = join(dir, name); writeFileSync(path, text); return path; };
  const storage = file('storage.c', provider.source);
  const probe = file('probe.c', `#include <stdint.h>
extern unsigned char *left(void), *right(void), *again(void);
extern unsigned char owner[512] __asm__("unk_20060");
int main(void) {
    if (left() != owner || again() != owner || (uintptr_t)right() - (uintptr_t)left() != 512) return 1;
    if (owner[0] || again()[511] || right()[0] || right()[511]) return 2;
    left()[0] = 19; again()[511] = 27; right()[0] = 33;
    return again()[0] != 19 || owner[511] != 27 || *right() != 33;
}`);
  const cc = process.env.CC || 'cc', exe = join(dir, 'test');
  const readProbe = file('read.c', `#include <stdint.h>
extern uint8_t *first(void);
extern uint32_t read_inside(void);
int main(void) { first()[4] = 73; return read_inside() != 73; }`);
  execFileSync(cc, ['-std=gnu11','-O2','-Wall','-Werror', file('view.c', view.source),
    file('view-owner.c', view.imageZeroFillProvider.source), readProbe, '-o', exe]);
  execFileSync(exe);
  for (const sources of [[together.source], [left.pseudocode, buildCTranslationUnit([right, second]).source]]) {
    const files = sources.map((source, i) => file('unit' + i + '.c', source));
    const flags = ['-std=gnu11','-O2','-Wall','-Werror', ...files, probe, storage, '-o', exe];
    execFileSync(cc, flags);
    execFileSync(exe);
    const duplicate = spawnSync(cc, [...flags, storage], {encoding:'utf8'});
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /multiple definition|duplicate symbol/i);
  }
});

test('REG-ELF-LOCAL-BSS: unavailable engine cannot synthesize a local snapshot', async () => {
  const { wasmElfLocalBssSizes } = await import('../js/core/hex-engine-bridge.js');
  const { resetHexEngineForTest } = await import('../js/core/hex-engine-wasm.js');
  const { buf } = localBssFixture();
  const saved = globalThis.__HEX_ENGINE_WASM_BYTES__;
  try {
    resetHexEngineForTest();
    globalThis.__HEX_ENGINE_WASM_BYTES__ = new Uint8Array([1]);
    const query = opts => wasmElfLocalBssSizes(buf, [0x20060n], opts);
    assert.equal(query({_engine:'js'}), null);
    assert.equal(query({}), null);
    assert.throws(() => query({engineOnly:true}), {code:'AUTO_WASM_REQUIRED', operation:'hex_engine_elf_local_bss_sizes'});
  } finally {
    if (saved === undefined) delete globalThis.__HEX_ENGINE_WASM_BYTES__;
    else globalThis.__HEX_ENGINE_WASM_BYTES__ = saved;
    resetHexEngineForTest();
  }
});

test('a linked ADRP store and return share the same live NOBITS object', async (t) => {
  const {buf, words, object, d} = localBssFixture();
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

// Migration of the four old synthetic JS proof tests (#10308): the forged
// compatibility graphs below are deliberately kept as trust-boundary inputs.
// The tests preserve every original graph variation, including formerly
// admitted ones, but verify no publication without an actual native result.
// They do not claim the old graph predicate itself was exercised. The real
// machine control classes include test_address_flow, test_pointer_inputs,
// and test_forwarded_string_inputs in test_arm64_ir_ssa_native.cpp, plus
// returned-pointer/escape controls in test_ir_decompile_native.cpp's
// test_pointer_flow. Actual product fixtures are REG-WASM-FRAME-INPUTS
// and REG-NATIVE-POINTER-ORACLE. These are not one-to-one synthetic proofs.
test('REG-ELF-LIFTED-POINTERS: unattested direct, spilled and joined graph cannot mint pointer roles', async () => {
  const { standalonePointerView } = await import('../js/decompile.js');
  const live = {name:'bytes', address:0x20060n, size:1024, type:'uint8_t[1024]', provenance:'elf-local-live-binding'};
  const signature = 'uint64 produce(uint64 a1, uint64 a2)';
  const result = {signature, ctx:{liveGlobalBindings:[live]}, ir:{arch:'arm64', instructions:[]},
    types:{ret:{type:'unknown'}, args:[0,1].map(index => ({index,reg:'x'+index,type:'unknown'}))}};
  const lines = [
    'extern uint8 bytes[1024] __asm__("unk_20060"); /* hex: live zero-fill at 0x20060 */',
    signature, '{', 'uint8_t *input = (uint8_t *)a1;', 'uint8_t b = *input;',
    '*(uint32_t *)a2 = b;', 'return (uintptr_t)bytes;', '}',
  ].map((text,i) => ({kind:i === 1 ? 'sig' : i === 3 ? 'decl' : 'stmt', text, row:i}));
  // All these hand-built graphs intentionally have no exact native result.
  // Corresponding native invariant classes (not one-to-one synthetic
  // proofs) are exercised by test_address_flow, test_pointer_inputs and
  // test_forwarded_string_inputs and the source-known product fixtures.
  const project = (items, res = result, opts = {}) => {
    const input = {...res, engine:'js', lines:items, opts, ctx:{...res.ctx,liftedPointerView:true}};
    const out = standalonePointerView(input);
    assert.equal(out,input,'a graph without native authority cannot alter the producer');
    return out.lines;
  };
  const after = project(lines);
  assert.equal(after[1].text, signature);
  assert.equal(after[6].text, 'return (uintptr_t)bytes;');
  assert.equal(lines[1].text, signature);
  assert.deepEqual(after.map(l => l.row), lines.map(l => l.row));
  assert.equal(project(lines, result, {functionPrototype:{returnType:'uint64'}}), lines);
  assert.equal(project(lines, {...result, prototype:{arguments:[{type:'uint64'}]}}), lines);
  assert.equal(project(lines, {...result, types:{...result.types,ret:{type:'uint64'}}}), lines);
  assert.equal(project(lines, {...result, ctx:{liveGlobalBindings:[{...live,extentConflict:true}]}}), lines);
  const replace = (index,text) => lines.map((l,i) => i === index ? {...l,text} : l);
  for (const extra of ['return 7;', 'return (uintptr_t)other;', 'return (uintptr_t)bytes + 4;']) {
    const mixed = [...lines.slice(0,6), {kind:'stmt', text:extra}, ...lines.slice(6)];
    assert.equal(project(mixed), mixed);
  }
  for (const bad of ['input = other;', 'uint8_t b = 0; /* *input */', 'a1 += 8;']) {
    assert.match(project(replace(4,bad))[1].text, /uint64 a1/);
  }
  assert.match(project(replace(5,'*(uint32_t *)(a2 + 1) = b;'))[1].text, /uint64 a2/);
  // REG-ELF-POINTER-WITNESS: the first read does not establish a
  // pointer if an alias also escapes, is reassigned, or becomes a scalar.
  const insert = (at, text) => [...lines.slice(0,at), {kind:'stmt',text}, ...lines.slice(at)];
  for (const text of ['sink = (uintptr_t)input ^ 85;', 'sink(input);', 'input = other;']) {
    assert.match(project(insert(5,text))[1].text,/uint64 a1/);
  }
  for (const text of ['if (0)', 'if (b > 1)', 'goto skip;', 'maybe_exit();']) {
    assert.match(project(insert(5,text))[1].text,/uint64 a2/);
    assert.match(project(insert(4,text))[1].text,/uint64 a1/);
  }
  const arg1 = {bits:64,id:17};
  const direct = {op:'load',row:4,block:0,addr:{base:arg1,disp:0n,size:1,precise:true}};
  const directView = instructions => project(lines, {...result,
    types:{...result.types,args:[{...result.types.args[0],valueId:17},result.types.args[1]]},
    ir:{...result.ir,entry:0,blocks:[{succ:[]}],instructions}});
  assert.match(directView([direct])[1].text,/uint64 a1/);
  for (const instructions of [
    [{...direct,block:1}], [{...direct,addr:{...direct.addr,base:{...arg1,id:18}}}],
    [{op:'call',row:3,block:0},direct],
    [direct,{op:'bin',sub:'xor',row:7,block:0,args:[{value:arg1}]}],
  ]) assert.match(directView(instructions)[1].text,/uint64 a1/);
  // A slot number alone cannot witness a pointer. Require the original
  // argument to reach a reload on the same frame and be dereferenced.
  const frame = {bits:64}, input = {bits:64, id:17};
  const slot = {base:frame, baseReg:'sp', precise:true, index:null, disp:24n, size:8};
  const spill = {row:3, block:0, op:'store', addr:slot, loc:{kind:'stack'}, args:[{value:input}]};
  const load = {row:8, block:1, op:'load', addr:slot};
  const use = {row:9, block:1, op:'load', addr:{base:{bits:64,def:load}, index:null, precise:true}};
  const spilled = replace(3,'stack_buf[3] = a1;');
  spilled[4] = {...spilled[4], text:'uint8_t b = *(uint8_t *)stack_buf[3];'};
  const withIr = instructions => project(spilled, {...result,
    types:{...result.types, args:[{...result.types.args[0], valueId:17}, result.types.args[1]]},
    ir:{...result.ir, entry:0, blocks:[{succ:[1]},{succ:[]}], instructions}});
  const recovered = withIr([spill,load,use]);
  assert.equal(recovered[1].text,signature);
  assert.equal(recovered[3].text,'stack_buf[3] = a1;');
  for (const instructions of [
    [spill,load],
    [spill,{...spill, row:4,addr:{...slot,baseReg:'x8'}},load,use],
    [spill,{op:'call', block:0, row:4, args:[{value:frame}]},load,use],
    [spill,{op:'opaque', block:0, row:4},load,use],
    [spill,{...spill, row:4,addr:{...slot,disp:28n,size:4}},load,use],
    [{...spill,addr:{...slot,base:{bits:64}}},load,use],
    [{...spill,addr:{...slot,size:4}},load,use],
    [{...spill,args:[{value:{bits:64,id:18}}]},load,use],
  ]) assert.match(withIr(instructions)[1].text,/uint64 a1/);
  // An entry test on a dereferenced input byte can lead straight to the
  // other argument's reload. Clobbers on that path invalidate the witness.
  const both = spilled.map((l,i) => i === 5 ? {...l,text:'stack_buf[1] = a2;'} : l);
  const outSlot = {...slot,disp:8n};
  const second = {...spill,row:5,addr:outSlot,args:[{value:{bits:64,id:18}}]};
  const read = {...use,addr:{...use.addr,size:1,disp:0n}};
  const cmp = {op:'cmp',sub:'sub',row:10,block:1,args:[{value:{def:read}},{value:{const:0n}}]};
  const branch = {op:'cbr',cond:'eq',row:11,block:1,args:[{value:{def:cmp}}]};
  const reload = {...load,block:2,row:12,addr:outSlot};
  const write = {...use,block:2,row:13,op:'store',addr:{...use.addr,base:{bits:64,def:reload}}};
  const guarded = (test, extra = [], third = [], successors = [2,3]) => project(both, {...result,
    types:{...result.types,args:result.types.args.map((a,i) => ({...a,valueId:17+i}))},
    ir:{...result.ir,entry:0,blocks:[{succ:[1]},{succ:successors},{succ:[]},{succ:third}],
      instructions:[spill,second,load,read,cmp,test,...extra,reload,write]}});
  assert.match(guarded(branch)[1].text,/uint64 a2/);
  assert.match(guarded({...branch,cond:'gt'})[1].text,/uint64 a2/);
  assert.match(guarded(branch,[{op:'call',block:2,row:11}])[1].text,/uint64 a2/);

  // REG-ELF-SPILL-JOIN: an integer is valid on the path which replaces
  // the slot with a different pointer before the common dereference.
  // The same write is harmless on a branch which exits independently.
  const overwrite = {op:'store',block:3,row:11,addr:outSlot};
  for (const effect of [
    overwrite,
    {...overwrite,addr:{...outSlot,size:2,disp:14n}},
    {...overwrite,addr:{...outSlot,baseReg:'x8'}},
    {...overwrite,op:'call'},
    {...overwrite,op:'opaque'},
  ]) {
    assert.equal(guarded(branch,[effect])[1].text,signature);
    for (const order of [[2,3],[3,2]]) {
      const joined = guarded(branch,[effect],[2],order);
      assert.equal(joined[1].text,signature);
      assert.equal(joined[5].text,'stack_buf[1] = a2;');
    }
  }
  assert.match(guarded(branch,[{...overwrite,addr:{...outSlot,disp:16n}}],[2])[1].text,/uint64 a2/);
  assert.match(guarded(branch,[],[2])[1].text,/uint64 a2/);
  // A separate arithmetic use of the reload or the same slot is not
  // proof of a pointer-only parameter, even with an address use.
  const scalar = {op:'bin',sub:'xor',row:14,block:2,args:[{value:{bits:64,def:reload}}]};
  assert.match(guarded(branch,[scalar])[1].text,/uint64 a2/);
  const otherLoad = {...reload,row:14};
  assert.match(guarded(branch,[otherLoad,{...scalar,row:15,args:[{value:{bits:64,def:otherLoad}}]}])[1].text,/uint64 a2/);
  assert.match(guarded(branch,[{...scalar,args:[{value:{bits:64,id:18}}]}])[1].text,/uint64 a2/);
  const narrow = {...otherLoad,addr:{...outSlot,disp:12n,size:4}};
  assert.match(guarded(branch,[narrow,{...scalar,row:15,args:[{value:{bits:32,def:narrow}}]}])[1].text,/uint64 a2/);

  // Reject frame aliases, address-taken slots and unresolved reads,
  // including uses on an independently exiting branch.
  const add = {op:'bin',sub:'add',block:3,row:14,args:[{value:frame},{value:{bits:64,const:8n}}]};
  const addr = {bits:64,def:add};
  const aliasLoad = {...otherLoad,block:3,row:15,loc:{kind:'stack'},
    addr:{...outSlot,baseReg:'x8',base:addr,disp:0n,stack:true}};
  for (const extra of [
    [add,aliasLoad], [add,{op:'call',block:3,row:15,args:[{value:addr}]}],
    [{...aliasLoad,addr:{...aliasLoad.addr,baseReg:'x29',base:{bits:64,reg:'x29'}}}],
    [{...aliasLoad,addr:null}], [{...aliasLoad,addr:{...outSlot,precise:false}}],
    [{op:'call',block:3,row:15,args:[{value:frame}]}],
  ]) assert.match(guarded(branch,extra)[1].text,/uint64 a2/);

  // The load must reach the dereference without an intervening exit.
  const later = {...use,row:10};
  // REG-ELF-PRESPILL-EXIT: the entry prefix may exit before the spill.
  const entryLoad = {...load,block:0};
  const entryUse = {...use,block:0,addr:{...use.addr,base:{bits:64,def:entryLoad}}};
  const save = {...spill,row:2,addr:{...slot,disp:16n},args:[]};
  assert.match(withIr([save,spill,entryLoad,entryUse])[1].text,/uint64 a1/);
  for (const effect of [{op:'call'},{op:'opaque'},{op:'trap'},
    {op:'mov',memoryBarrier:true},{op:'bin',memKills:[{}]}]) {
    assert.match(withIr([spill,load,{block:1,row:9,...effect},later])[1].text,/uint64 a1/);
    const before = {block:0,row:2,...effect};
    assert.match(withIr([before,spill,entryLoad,entryUse])[1].text,/uint64 a1/);
    assert.match(withIr([before,spill,load,use])[1].text,/uint64 a1/);
  }
  // Follow all ordinary copies of a reload. A bit transfer to an FP
  // register isn't an ordinary copy, and limits must fail closed.
  const zero = {...add,block:2,row:13,dst:{bits:64},
    args:[{value:write.addr.base},{value:{bits:64,const:0n}}]};
  const bitMove = {op:'mov',sub:'fmov',row:14,block:2,dst:{bits:64},args:[{bits:64,value:write.addr.base}]};
  const consume = def => ({...scalar,row:90,args:[{value:{bits:64,def}}]});
  assert.match(guarded(branch,[bitMove])[1].text,/uint64 a2/);
  assert.match(guarded(branch,[zero,consume(zero)])[1].text,/uint64 a2/);
  const copies = [];
  let value = write.addr.base;
  for (let k = 0; k < 65; k++) {
    const copy = {...bitMove,row:14+k,sub:null,dst:{bits:64},args:[{bits:64,value}]};
    copies.push(copy);
    value = {bits:64,def:copy};
    if (k === 15 || k === 64) assert.match(guarded(branch,[...copies,consume(copy)])[1].text,/uint64 a2/);
  }
  assert.match(guarded(branch,copies)[1].text,/uint64 a2/);

});

test('REG-ELF-LIFTED-POINTERS: unattested display stays raw and leaves multi-function callers intact', async () => {
  const { standalonePointerView } = await import('../js/decompile.js');
  const { buildCTranslationUnit } = await import('../js/analysis/query/translation-unit.js');
  const signature = 'uint64 produce(uint64 a1)';
  const lines = [
    '/* hex: standalone external globals (stripped by translation unit packager). */',
    'extern uint8 bytes[1024] __asm__("unk_20060"); /* hex: live zero-fill at 0x20060 */',
    signature, '{', '*(uint32_t *)a1 = 1;', 'return (uintptr_t)bytes;', '}',
  ].map((text,i) => ({kind:i === 2 ? 'sig' : i === 1 ? 'decl' : 'stmt', text, row:i}));
  const fn = {address:0x400n, signature, lines, pseudocode:lines.map(l => l.text).join('\n'),
    engine:'js', ctx:{liftedPointerView:true, renderedGlobalAddresses:[{name:'bytes',address:0x20060n}], liveGlobalBindings:[
      {name:'bytes', address:0x20060n, size:1024, type:'uint8_t[1024]', provenance:'elf-local-live-binding'},
    ]}, ir:{arch:'arm64', instructions:[]}, types:{ret:{type:'unknown'}, args:[{index:0,reg:'x0',type:'unknown'}]}};
  const caller = {address:0x408n, pseudocode:'uint64 caller(uint64 a1)\n{\n    return produce(a1);\n}'};
  const before = buildCTranslationUnit([fn,caller]);
  assert.equal(standalonePointerView(fn).signature, signature);
  assert.equal(standalonePointerView(fn),fn);
  const { reduceDecompileResultForTransfer } = await import('../js/platform/decompile-rpc.js');
  const display = reduceDecompileResultForTransfer(fn);
  assert.equal(display.signature, signature);
  assert.equal(display.pseudocode, standalonePointerView(fn).pseudocode);
  assert.equal(display.ir, undefined);
  assert.equal(fn.signature, signature);
  const unit = buildCTranslationUnit([fn,caller]);
  assert.equal(unit.source, before.source);
  assert.ok(unit.functions.every(f => !f.syntaxOnly));
  assert.match(unit.source,/return produce\(a1\);/);
});

test('REG-ELF-LIFTED-POINTERS: unattested grouped cursor, scaled base and common-exit stores stay raw', async () => {
  const { standalonePointerView } = await import('../js/decompile.js');
  const signature = 'uint64 collect(uint64 a1, uint64 a2)';
  const binding = {name:'bytes', address:0x20060n, size:1024, type:'uint8_t[1024]', provenance:'elf-local-live-binding'};
  const args = [0,1].map(index => ({index,reg:'x'+index,type:'unknown',valueId:17+index}));
  const [src,dst] = args.map(a => ({kind:'arg', reg:a.reg, bits:64, id:a.valueId}));
  const lines = [
    'extern uint8 bytes[1024] __asm__("unk_20060"); /* hex: live zero-fill at 0x20060 */',
    signature, '{', 'uint8_t *cursor, *p = (uint8_t *)a1;', 'uint64 n;',
    'n = *p;', 'if (n) {', 'cursor = p;', '}', '*(uint32_t *)a2 = n;', 'return (uintptr_t)bytes;', '}',
  ].map((text,row) => ({text,row,kind:row === 1 ? 'sig' : [3,4].includes(row) ? 'decl' : 'stmt'}));
  const effect = (i, family, operationKind) => ({...i,extra:{attributes:{machineEffects:{
    architectureId:'arm64',bundleCompleteness:'exact',bundleMetadata:{family},operationKind,
  }}}});
  const addr = (base,size) => ({precise:true,base,size,disp:0n});
  const read = effect({op:'load',row:5,block:0,addr:addr(src,1)},'arm64-memory','memory-read');
  read.dst = {bits:8,id:19,def:read};
  const branch = effect({op:'cbr',row:6,block:0,args:[{value:read.dst,bits:8}]},'control');
  Object.assign(branch.extra,{kind:'cbz',targetBlock:2,fallthroughBlock:1});
  const copy = effect({op:'mov',row:7,block:1,args:[{value:src,bits:64}]},'integer');
  copy.dst = {bits:64,def:copy,id:20};
  const join = {op:'phi',row:9,block:2,args:[dst,dst].map(value=>({value,bits:64}))};
  join.dst = {bits:64,def:join,id:21};
  const write = effect({op:'store',row:9,block:2,addr:addr(join.dst,4)},'arm64-memory','memory-write');
  const ret = effect({op:'ret',row:10,block:2},'control');
  const unattested = input => {
    const out = standalonePointerView(input);
    assert.equal(out,input,'unattested grouped/PHI/import/index graph cannot alter display');
    return out;
  };
  const check = (extra=[], body=lines, blocks=[{succ:[1,2]},{succ:[2]},{succ:[]}]) =>
    unattested({signature,engine:'js',lines:body,ctx:{liftedPointerView:true,liveGlobalBindings:[binding]},
      types:{ret:{type:'unknown'},args},ir:{arch:'arm64',entry:0,blocks,
        instructions:[read,branch,copy,join,write,ret,...extra]}}).signature;
  assert.equal(check(),signature);
  const replace = (row,text) => lines.map(l=>l.row===row ? {...l,text} : l);
  for (const text of ['cursor = (uintptr_t)p ^ 1;', 'p = other;', 'sink(p);'])
    assert.match(check([],replace(7,text)),/uint64 a1/);
  const scalar = value => effect({op:'bin',sub:'xor',block:1,row:8,args:[{value,bits:64}]},'integer');
  assert.match(check([scalar(copy.dst)]),/uint64 a1/);
  assert.match(check([scalar(join.dst)]),/uint64 a2/);
  // REG-ELF-CURSOR-DOMAIN: following all consumers is insufficient if
  // an incoming value at a join has no pointer provenance.
  const merge = {op:'phi',row:9,block:2,args:[copy.dst,{bits:64,const:0x4141n}].map(value=>({value,bits:64}))};
  merge.dst = {bits:64,def:merge,id:22};
  const mergedRead = {...read,row:10,block:2,addr:addr(merge.dst,1)};
  assert.match(check([merge,mergedRead]),/uint64 a1/);
  merge.args[1].value = src;
  assert.match(check([merge,mergedRead]),/uint64 a1/);
  // Dead dominance-frontier register PHIs feeding only unused ABI args are benign,
  // whereas an active call arg or non-dominance-frontier mixed PHI is rejected.
  const ctype = {op:'call',row:10,block:2,args:[merge.dst].map(value=>({value,bits:64})),
    extra:{target:0x7d0n,indirect:false,attributes:{machineEffects:{
      architectureId:'arm64',bundleCompleteness:'exact',bundleMetadata:{direct:true}}}}};
  const deadPhi = {op:'phi',row:9,block:2,args:[copy.dst,{bits:64,const:0x4141n}].map(value=>({value,bits:64})),
    incoming:[{from:1,value:copy.dst},{from:0,value:{bits:64,const:0x4141n}}],
    extra:{proof:{kind:'dominance-frontier'}}};
  deadPhi.dst = {bits:64,def:deadPhi,id:23};
  deadPhi.incoming[1].value = deadPhi.args[1].value;
  const checkImports = (pointerImports, extra=[]) =>
    unattested({signature,engine:'js',lines,ctx:{liftedPointerView:true,liveGlobalBindings:[binding],pointerImports},
      types:{ret:{type:'unknown'},args},ir:{arch:'arm64',entry:0,blocks:[{succ:[1,2]},{succ:[2]},{succ:[]}],
        instructions:[read,branch,copy,join,write,ret,...extra]}}).signature;
  const ctypeCall = {...ctype,args:[{value:deadPhi.dst,bits:64}]};
  assert.match(checkImports(new Map([[0x7d0n,'__ctype_b_loc']]),[deadPhi,ctypeCall]),/uint64 a1/);
  const noProofPhi = {...deadPhi,extra:{}};
  noProofPhi.dst = {bits:64,def:noProofPhi,id:24};
  assert.match(checkImports(new Map([[0x7d0n,'__ctype_b_loc']]),[noProofPhi,{...ctype,args:[{value:noProofPhi.dst,bits:64}]}]),/uint64 a1/);

  // REG-ELF-ENDPTR (direct mode): private endptr at SP dominated by strtol,
  // rejecting clobbers, unrelated strtol slot leaks, and store-only args passed to strtol.
  const sp = {reg:'sp',bits:64,id:25};
  const spSave = effect({op:'store',row:3,block:0,loc:{kind:'stack'},addr:{precise:true,base:sp,baseReg:'sp',disp:16n,size:8},
    args:[{value:{const:0n,bits:64},bits:64}]},'arm64-memory','memory-write');
  const spArg = effect({op:'mov',row:7,block:1,args:[{value:sp,bits:64}]},'integer');
  spArg.dst = {bits:64,def:spArg,id:26,reg:'x1'};
  const cursorArg = effect({op:'mov',row:7,block:1,args:[{value:copy.dst,bits:64}]},'integer');
  cursorArg.dst = {bits:64,def:cursorArg,id:27,reg:'x0'};
  const strtolDirect = {op:'call',row:8,block:1,
    args:[cursorArg.dst,spArg.dst,{bits:64,const:10n,reg:'x2'}].map(value=>({value,bits:64})),
    extra:{target:0x7e0n,indirect:false,attributes:{machineEffects:{
      architectureId:'arm64',bundleCompleteness:'exact',bundleMetadata:{direct:true}}}}};
  const endLoad = effect({op:'load',row:9,block:1,addr:{precise:true,base:sp,baseReg:'sp',disp:0n,size:8}},
    'arm64-memory','memory-read');
  endLoad.dst = {bits:64,def:endLoad,id:28};
  const endStep = effect({op:'bin',sub:'add',row:10,block:1,
    args:[{value:endLoad.dst,bits:64},{value:{const:1n,bits:64},bits:64}]},'integer');
  endStep.dst = {bits:64,def:endStep,id:29};
  const endStore = effect({op:'store',row:11,block:1,addr:{precise:true,base:sp,baseReg:'sp',disp:0n,size:8},
    args:[{value:endStep.dst,bits:64}]},'arm64-memory','memory-write');
  const directImports = new Map([[0x7e0n,'strtol']]);
  assert.equal(checkImports(directImports,[spSave,spArg,cursorArg,strtolDirect,endLoad,endStep,endStore]),
    signature);
  assert.match(checkImports(directImports,[spSave,spArg,cursorArg,strtolDirect,endLoad,
    {...endStore,args:[{value:{const:0x4141n,bits:64},bits:64}]}]),/uint64 a1/);
  // Unrelated strtol(other, sp, 10) cannot launder a1 through [sp+0] into xor.
  const otherArg = {bits:64,const:0x5000n,reg:'x0'};
  const otherCall = {...strtolDirect,args:[otherArg,spArg.dst,{bits:64,const:10n,reg:'x2'}].map(value=>({value,bits:64}))};
  const leakStore = {...endStore,args:[{value:copy.dst,bits:64}]};
  assert.match(checkImports(directImports,[spSave,spArg,otherCall,leakStore,endLoad,scalar(endLoad.dst)]),/uint64 a1/);
  // Store-only output pointer a2 passed as strtol arg0 must not bypass endptr checks.
  const dstArg = effect({op:'mov',row:7,block:1,args:[{value:dst,bits:64}]},'integer');
  dstArg.dst = {bits:64,def:dstArg,id:30,reg:'x0'};
  const dstCall = {...strtolDirect,args:[dstArg.dst,spArg.dst,{bits:64,const:10n,reg:'x2'}].map(value=>({value,bits:64}))};
  assert.match(checkImports(directImports,[spSave,spArg,dstArg,dstCall,endLoad]),/uint64 a2/);

  assert.match(check([],lines,[{succ:[1,2]},{succ:[]},{succ:[]}]),/uint64 a2/);
  join.args[0].value = src;
  assert.match(check(),/uint64 a2/);
  join.args[0].value = dst;
  for (const op of ['call','trap','opaque']) {
    const hazard = effect({op,row:4,block:0},'control');
    assert.equal(check([hazard]),signature);
  }

  // The shifted index is a scalar even if its width is 64 bits.
  const scaled = replace(5,'n = p[a2];');
  scaled[3] = {...scaled[3],text:'uint32_t *cursor, *p = (uint32_t *)a1;'};
  scaled.splice(6,4);
  const indexed = {...read,addr:{...read.addr,index:dst,size:4,scale:2}};
  const projectIndex = access => unattested({signature,engine:'js',lines:scaled,
    ctx:{liftedPointerView:true,liveGlobalBindings:[binding]},types:{ret:{type:'unknown'},args},
    ir:{arch:'arm64',entry:0,blocks:[{succ:[]}],instructions:[access,{...ret,block:0}]}}).signature;
  assert.equal(projectIndex(indexed),signature);
  assert.match(projectIndex({...indexed,addr:{...indexed.addr,scale:1}}),/uint64 a1/);
  assert.match(projectIndex({...indexed,addr:{...indexed.addr,base:dst,index:src}}),/uint64 a1/);
  assert.match(projectIndex({...indexed,addr:{...indexed.addr,precise:false}}),/uint64 a1/);
});

test('REG-ELF-LIFTED-POINTERS: unattested forwarded spill, frame escape, overwrite and loop lifetime stay raw', async () => {
  const { standalonePointerView } = await import('../js/decompile.js');
  const signature = 'uint64 scan(uint64 a1)';
  const lines = ['extern uint8 data[256] __asm__("unk_30000"); /* hex: live zero-fill at 0x30000 */',
    signature, '{', 'stack_buf[0] = a1;', 'stack_buf[2] = a1;', 'return (uintptr_t)data;', '}']
    .map((text,row)=>({text,row,kind:row === 1 ? 'sig' : 'stmt'}));
  const arg = {kind:'arg',id:42,reg:'x0',bits:64};
  const frame = {reg:'sp',bits:64,id:12};
  const mem = (op,block,row,base,disp,size=8) => ({op,block,row,addr:{base,disp,size,baseReg:base.reg,precise:true},
    extra:{attributes:{machineEffects:{architectureId:'arm64',bundleCompleteness:'exact',
      operationKind:op === 'store' ? 'memory-write' : 'memory-read',bundleMetadata:{family:'arm64-memory'}}}}});
  const save = {...mem('store',0,3,frame,0n),args:[{value:arg,bits:64}],loc:{kind:'stack'},memoryBarrier:true,
    memKills:[{kind:'unknown',regionId:'unresolved'}]};
  save.memDef = {inst:save,aliasRelation:'must'};
  const reload = {...mem('load',0,4,frame,0n),op:'mov',sub:'memory-forward',memoryAliasRelation:'must',
    memUse:{inst:save},args:save.args};
  reload.dst = {bits:64,id:43,def:reload};
  const cursor = {...save,row:5,addr:{...save.addr,disp:16n},args:[{value:reload.dst,bits:64}]};
  cursor.memDef = {inst:cursor,aliasRelation:'must'};
  lines[4].row = 5;
  const load = mem('load',1,6,frame,16n);
  load.dst = {bits:64,id:44,def:load};
  const read = mem('load',1,7,load.dst,0n,1);
  read.dst = {bits:8,id:45,def:read};
  const binding = {name:'data',address:0x30000n,size:256,type:'uint8_t[256]',provenance:'elf-local-live-binding'};
  const loop = [{succ:[1]},{succ:[2]},{succ:[1]}];
  const unattested = input => {
    const out = standalonePointerView(input);
    assert.equal(out,input,'unattested graph must remain unchanged');
    return out.lines;
  };
  const withImports = (pointerImports,blocks,...extra) =>
    unattested({signature, engine:'js', lines, ctx:{liftedPointerView:true,liveGlobalBindings:[binding],pointerImports},
    ir:{arch:'arm64',entry:0,blocks,
      instructions:[save,reload,cursor,load,read,...extra]},
    types:{ret:{type:'unknown'},args:[{type:'unknown',index:0,reg:'x0',valueId:42}]}})[1].text;
  const project = (...extra) => withImports(undefined,loop,...extra);
  assert.equal(project(),signature);
  const add = {op:'bin',sub:'add',row:8,block:2,args:[{value:frame,bits:64},{value:{bits:64,const:16n},bits:64}],
    extra:{attributes:{machineEffects:{architectureId:'arm64',bundleCompleteness:'exact'}}}};
  add.dst = {bits:64,id:46,def:add,reg:'x9'};
  for (const extra of [
    [add,mem('load',2,9,add.dst,0n)], [add,mem('store',2,9,add.dst,0n)],
    [mem('store',2,9,frame,4n,4)], [mem('store',0,4,frame,16n)],
    [mem('store',2,9,frame,0n)], [mem('load',2,9,frame,20n,4)],
    [{...add,sub:'xor',args:[{value:load.dst,bits:64}]}],
    [{...add,op:'call',args:[{value:frame,bits:64}]}],
  ]) assert.equal(project(...extra),signature);
  // REG-ELF-CURSOR-UPDATE: the back edge can carry a different
  // value. Only a full-width step from this very cursor may reach it.
  const again = mem('load',2,8,frame,16n);
  again.dst = {bits:64,id:47,def:again};
  const step = {...add,row:9,args:[{value:again.dst,bits:64},{value:{const:1n,bits:64},bits:64}]};
  step.dst = {bits:64,id:48,def:step};
  const update = value => ({...mem('store',2,10,frame,16n),args:[{value,bits:64}]});
  assert.equal(project(again,step,update(step.dst)),signature);
  assert.equal(project(update({const:0x4141n,bits:64})),signature);
  assert.equal(project(update(again.dst)),signature);
  again.addr.disp = 24n;
  assert.equal(project(again,step,update(step.dst)),signature);
  again.addr.disp = 16n;
  step.args[1].value.const = 4n;
  assert.equal(project(again,step,update(step.dst)),signature);
  // REG-ELF-FRAME-DOMAIN: machine displacements wrap modulo 2^64.
  const modulus = 1n << 64n;
  const pointer = signature, scalar = signature; // neither graph proves a native role
  for (const disp of [modulus - 4n,modulus + 16n])
    assert.equal(project(mem('store',2,9,frame,disp)),scalar);

  // REG-ELF-CURSOR-DOMAIN: neither a CMP label nor addressSemantic
  // licenses integer consumers of the whole pointer or its low word.
  const flags = {attributes:{machineEffects:{architectureId:'arm64',bundleCompleteness:'exact',
    operationKind:'value',bundleMetadata:{family:'flags',widthBits:64},operationMetadata:{sourceMnemonic:'cmp'}}}};
  const trunc = {...add,op:'mov',sub:'trunc',args:[{value:load.dst,bits:64}],extra:flags};
  trunc.dst = {bits:32,id:49,def:trunc};
  const compare = value => ({...add,op:'cmp',sub:'sub',row:9,extra:flags,
    args:[value,{bits:value.bits,const:0x4141n}].map(value=>({value,bits:value.bits}))});
  assert.equal(project(trunc,compare(trunc.dst)),scalar);
  assert.equal(project(compare(load.dst)),scalar);
  // Valid 64-bit pointer equality CMP with confined NZCV flag writes passes,
  // while ordered branch conditions or non-dead NZCV.C consumers are rejected.
  const cmpMeta = (operationKind, sourceMnemonic = 'cmp') => ({attributes:{machineEffects:{
    architectureId:'arm64',bundleCompleteness:'exact',instructionId:'cmp64',operationKind,
    bundleMetadata:{family:'flags',widthBits:64},operationMetadata:{sourceMnemonic,widthBits:64}}}});
  const cmpNull = {op:'cmp',sub:'sub',block:2,row:9,
    args:[{value:load.dst,bits:64},{value:{const:0n,bits:64},bits:64}],extra:cmpMeta('value')};
  cmpNull.dst = {bits:1,id:53,def:cmpNull};
  const cmpSub = {op:'bin',sub:'sub',block:2,row:9,args:cmpNull.args,extra:cmpMeta('value')};
  cmpSub.dst = {bits:64,id:54,def:cmpSub};
  const cmpZBit = {op:'un',sub:'is-zero',block:2,row:9,args:[{value:cmpSub.dst,bits:64}],extra:cmpMeta('value')};
  cmpZBit.dst = {bits:1,id:55,def:cmpZBit};
  const cmpCBit = {op:'bfx',sub:'extract',block:2,row:9,args:[{value:cmpSub.dst,bits:64}],extra:cmpMeta('value')};
  cmpCBit.dst = {bits:1,id:56,def:cmpCBit};
  const nzcvZ = {op:'mov',block:2,row:9,args:[{value:cmpZBit.dst,bits:1}],extra:cmpMeta('flag-write')};
  nzcvZ.dst = {bits:1,id:57,def:nzcvZ,reg:'NZCV.Z'};
  const nzcvC = {op:'mov',block:2,row:9,args:[{value:cmpCBit.dst,bits:1}],extra:cmpMeta('flag-write')};
  nzcvC.dst = {bits:1,id:58,def:nzcvC,reg:'NZCV.C'};
  const readZ = {op:'mov',block:2,row:10,args:[{value:nzcvZ.dst,bits:1}],extra:cmpMeta('flag-read','b.eq')};
  readZ.dst = {bits:1,id:59,def:readZ,reg:'NZCV.Z'};
  const cbrEq = {op:'cbr',cond:'eq',block:2,row:10,args:[{value:cmpNull.dst,bits:1}],
    extra:{attributes:{machineEffects:{architectureId:'arm64',bundleCompleteness:'exact'}}}};
  assert.equal(project(cmpNull,cmpSub,cmpZBit,cmpCBit,nzcvZ,nzcvC,readZ,cbrEq),pointer);
  assert.equal(project(cmpNull,cmpSub,cmpZBit,cmpCBit,nzcvZ,nzcvC,readZ,{...cbrEq,cond:'lt'}),scalar);
  const badFlagRead = {op:'mov',block:2,row:10,args:[{value:nzcvC.dst,bits:1}],extra:cmpMeta('flag-read','b.lo')};
  badFlagRead.dst = {bits:1,id:60,def:badFlagRead,reg:'NZCV.C'};
  assert.equal(project(cmpNull,cmpSub,cmpZBit,cmpCBit,nzcvZ,nzcvC,readZ,cbrEq,badFlagRead),scalar);
  const subLeak = {...add,row:10,sub:'xor',args:[{value:cmpSub.dst,bits:64}]};
  subLeak.dst = {bits:64,id:61,def:subLeak};
  assert.equal(project(cmpNull,cmpSub,cmpZBit,cmpCBit,nzcvZ,nzcvC,readZ,cbrEq,subLeak),scalar);

  for (const offset of [load.dst,{bits:64,const:0x4141n}]) {
    const doubled = {...add,extra:{...add.extra,addressSemantic:true},
      args:[load.dst,offset].map(value=>({value,bits:64}))};
    doubled.dst = {bits:64,id:50,def:doubled};
    assert.equal(project(doubled),scalar);
  }
  const global = mem('store',2,11,{bits:64,const:binding.address},0n,4);
  Object.assign(global.addr,{index:{bits:32},scale:2});
  assert.equal(project(global),pointer);
  global.addr.scale = 1;
  assert.equal(project(global),scalar);

  // verifiedElfPointerImports fails closed on non-ELF and PLT-less ELF bytes.
  const { verifiedElfPointerImports } = await import('../js/core/hex-engine-bridge.js');
  assert.equal(verifiedElfPointerImports(null).size, 0);
  assert.equal(verifiedElfPointerImports(new Uint8Array(16)).size, 0);
  assert.equal(verifiedElfPointerImports(localBssFixture().buf).size, 0);

  // REG-ELF-ENDPTR: only a direct, verified converter produces an end
  // pointer. The write must dominate each full-width read of its slot.
  again.dst.reg = 'x0';
  const end = {...add,row:9,args:[{value:frame,bits:64},{value:{const:24n,bits:64},bits:64}]};
  end.dst = {bits:64,id:51,def:end,reg:'x1'};
  const call = {op:'call',row:10,block:2,
    args:[again.dst,end.dst,{bits:64,const:10n,reg:'x2'}].map(value=>({value,bits:64})),
    extra:{target:0x700n,indirect:false,attributes:{machineEffects:{
      architectureId:'arm64',bundleCompleteness:'exact',bundleMetadata:{direct:true}}}}};
  const result = mem('load',2,12,frame,24n);
  result.dst = {bits:64,id:52,def:result};
  const replace = {...update(result.dst),row:13};
  const convert = (name='strtol',extra=[],blocks=loop) =>
    withImports(new Map([[call.extra.target,name]]),blocks,again,end,call,...extra,result,replace);
  assert.equal(convert(),pointer);
  assert.equal(convert('strtod'),pointer);
  for (const name of ['strcmp','memcpy','strtol@GLIBC_2.17'])
    assert.equal(convert(name),scalar);
  assert.equal(project(again,end,call,result,replace),scalar);
  call.extra.indirect = true;
  assert.equal(convert(),scalar);
  call.extra.indirect = false;
  for (const hazard of [mem('store',2,11,frame,24n),mem('store',2,11,frame,28n,4),
                        mem('load',2,9,frame,24n),mem('load',2,11,frame,24n,4)])
    assert.equal(convert('strtol',[hazard]),scalar);
  result.block = replace.block = 3;
  assert.equal(convert('strtol',[],[{succ:[1]},{succ:[2,3]},{succ:[3]},{succ:[1]}]),scalar);
  result.block = replace.block = 2;
  end.args[1].value.const = result.addr.disp = modulus - 8n;
  assert.equal(convert('strtol',[mem('store',2,11,frame,-8n)]),scalar);
  assert.equal(convert(),scalar);
  cursor.memKills = [{kind:'stack',regionId:'first-slot'}];
  assert.equal(project(),signature);
  cursor.memKills = save.memKills;
  reload.memoryAliasRelation = 'may';
  assert.equal(project(),signature);
});

test('REG-ELF-OFFSET-BSS binds the local byte output, including a forwarded return, never the page', async () => {
  const {buildCTranslationUnit} = await import('../js/analysis/query/translation-unit.js');
  const {buf,object} = localBssFixture();
  const store = '    *((uint8_t*)unk_20000 + 0x60) = v;';
  const addr = '(void*)((uint64_t)unk_20000 + 96)';
  const code = ['#include <stdint.h>', 'extern unsigned char unk_20000[];', 'void* fill(uint8_t v)', '{',
    '    void* v1;', store, '    v1 = ' + addr + ';', '    return v1;', '}'].join('\n');
  const emit = (text, fileBytes = buf) => materializeIrV2UnkGlobals(text, {fileBytes, linkedImageStorage:true, autoWasm:true});
  const out = emit(code);
  assert.deepEqual(out.sharedOutput, {address:0x20060n, size:1024});
  assert.match(out.text, /#ifndef HEX_EXTERNAL_BSS[^\n]*\n__asm__\("\.comm unk_20060,1024,32"\)/);
  assert.match(out.text, /__hex_live_20060\[\] __asm__\("unk_20060"\)/);
  assert.doesNotMatch(out.text, /unk_20000/);
  assert.match(emit(code.replace('v1 = ' + addr + ';\n    return v1;', 'return ' + addr + ';')).text, /\.comm unk_20060/);
  const tu = buildCTranslationUnit([{name:'fill', pseudocode:out.text}], {fileBytes:buf});
  assert.match(tu.source, /__hex_live_20060/);
  assert.doesNotMatch(tu.source, /\.comm |HEX_EXTERNAL_BSS/);
  for (const bad of [code.replace('96)', '97)'), code.replace('0x60','0x61'), code.replace(' = v;', ' += v;'),
    code.replace(store, '    v = *((uint8_t*)unk_20000 + 0x60);'), code.replace(store, ''),
    code.replace('return v1;', 'leak(v1); return v1;'), code.replace(store, store + '\n    leak(unk_20000);')]) {
    assert.doesNotMatch(emit(bad).text, /\.comm /);
  }
  const overlap = buf.slice();
  overlap.copyWithin(object + 24, object, object + 24);
  new DataView(overlap.buffer).setBigUint64(object + 32, 0x20061n, true);
  assert.doesNotMatch(emit(code, overlap).text, /\.comm /);
});

test('REG-ELF-UNMAPPED-NULL requires a pointer return and excludes both kinds of mapped zero', () => {
  const code = 'extern unsigned char unk_0[];\nvoid* f(void)\n{\n    return unk_0;\n}';
  function emit(text = code, {base=0x1000, section=0x1080, type=2} = {}) {
    const {buf} = buildMinimalElf64({payload:new Uint8Array(64),
      phdrs:[{flags:4, vaddr:base, filesz:160, memsz:160}],
      shdrs:[{}, {type:3,isShstr:true}, {name:'.rodata', type:1, flags:2, addr:section, offset:128, size:32}]});
    new DataView(buf.buffer).setUint16(16,type,true);
    return materializeIrV2UnkGlobals(text,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
  }
  assert.equal(emit().text, 'void* f(void)\n{\n    return ((void*)0);\n}');
  assert.equal(emit('\t' + code.replace('[];', '[]; /* c */\r')).text, emit().text);
  assert.equal(emit('/* c */ ' + code).text, emit().text);
  assert.equal(emit(code.replace('[];', '[]; /*\ncomment */')).text, code.replace('[];', '[]; /*\ncomment */'));
  const spliced = emit(code.replace('[];', '[]; // c\\\nstatic int hidden;'));
  assert.equal(spliced.text, emit().text);
  assert.equal(spliced.addedLines, -2);
  for (const opts of [{base:0}, {section:0}, {type:1}]) {
    assert.doesNotMatch(emit(code,opts).text, /\(void\*\)0/);
  }
  for (const text of [code.replace('void* f','uint64_t f'), code.replace('return unk_0;', 'return unk_0 + 8;'),
    code.replace('return', 'use(unk_0); return'), code.replace('return', 'return *(void**)')]) {
    assert.doesNotMatch(emit(text).text, /\(void\*\)0/);
  }
});

// REG-ELF-RELRO-STRINGS: a writable LOAD becomes immutable only for
// its GNU_RELRO pages. The loader and section view must name the same RELA.
// An oversized writable span rules out live storage here. Exercise that
// separate fallback with mapped, bounded pages in REG-ELF-RELRO-LIVE.
function relroStringsFixture({flags = 0x32, entsize = 1, size = 16, objects = [], bss = false} = {}) {
  const {buf} = buildMinimalElf64({
    payload:new Uint8Array(0x2000 - 64 - 4 * 56),
    phdrs:[{flags:4, vaddr:0x1000, filesz:0x800, memsz:0x800},
      {flags:6, offset:0x1000, vaddr:0x3000, filesz:0x1000, memsz:0x11000},
      {type:0x6474e552, offset:0x1000, vaddr:0x3000, filesz:0x1000, memsz:0x1000},
      {type:2, offset:0x400, vaddr:0x1400, filesz:64, memsz:64}],
    shstrtab:'\0.shstrtab\0.rodata\0.data.rel.ro\0.rela.dyn\0' + (bss ? '.bss\0' : ''),
    shdrs:[{}, {type:3,isShstr:true}, {name:'.rodata',type:1,flags,entsize,addr:0x1500,offset:0x500,size},
      {name:'.data.rel.ro',type:1,flags:3,addr:0x3000,offset:0x1000,size:24},
      {name:'.rela.dyn',type:4,flags:2,addr:0x1600,offset:0x600,size:72,entsize:24},
      {type:2,offset:0x700,size:(objects.length + 1)*24,entsize:24,link:1},
      ...(bss ? [{name:'.bss',type:8,flags:3,addr:0x4000,offset:0x2000,size:0x10000}] : [])],
  });
  const d = new DataView(buf.buffer);
  const set = (at,n) => d.setBigUint64(at,BigInt(n),true);
  [7,0x1600,8,72,9,24,0,0].forEach((v,i) => set(0x400 + 8*i,v));
  buf.set(new TextEncoder().encode('apple\0pear\0'),0x500);
  [0x1500,0x1506,0x1500].forEach((v,i) => {
    set(0x600 + i*24,0x3000 + i*8);
    set(0x608 + i*24,1027);
    set(0x610 + i*24,v);
  });
  objects.forEach(([va,length],i) => {
    const p = 0x700 + (i+1)*24;
    buf[p + 4] = 1; // STT_OBJECT
    d.setUint16(p + 6,2,true);
    set(p + 8,va);
    set(p + 16,length);
  });
  return {buf,set};
}

test('REG-ELF-RELRO-IDENTITY prefers a live binding even for a provable string table', () => {
  const {buf,set} = relroStringsFixture();
  // Bound the writable PT_LOAD to one page so both strategies are possible.
  set(64 + 56 + 40,0x1000);
  const code = 'extern unsigned char unk_3000[];\nvoid* pick(void)\n{\n    return *(void**)((uint8_t*)unk_3000 + 8);\n}';
  const out = materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
  assert.equal(out.unresolvedUnkCount,0);
  assert.equal(out.unresolvedRelocations,false);
  assert.match(out.text,/__hex_live_3000\[\] __asm__\("unk_3000"\)/);
  assert.doesNotMatch(out.text,/__hex_reloc_table_|__hex_reloc_str_/);
});

test('REG-ELF-RELRO-STRINGS materializes an immutable exact table and preserves pointer identity', async t => {
  const code = '#include <stdint.h>\nextern unsigned char unk_3000[];\nvoid* pick(void)\n{\n    return *(void**)((uint8_t*)unk_3000 + 0x8);\n}';
  const emit = (fileBytes,text = code) => materializeIrV2UnkGlobals(text,{fileBytes,linkedImageStorage:true,autoWasm:true});
  const out = emit(relroStringsFixture().buf);
  const formatted = code.replace('extern unsigned char unk_3000[];', '\textern unsigned char unk_3000[]; /* c */\r');
  assert.equal(emit(relroStringsFixture().buf, formatted).text, out.text);
  const duplicate = formatted.replace('\nvoid* pick', '\nextern unsigned char unk_3000[]; // duplicate\nvoid* pick');
  const repeated = emit(relroStringsFixture().buf, duplicate);
  assert.equal(repeated.text, out.text);
  assert.equal(repeated.addedLines, out.addedLines - 1);
  assert.match(out.text,/const char\s*\*\s*const \w+\[3\] __asm__\("unk_3000"\)/);
  assert.match(out.text,/#pragma weak __hex_reloc_table_3000\b/);
  assert.doesNotMatch(out.text,/constructor|__hex_live_|extern unsigned char/);
  const {mkdtempSync,rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {execFileSync} = await import('node:child_process');
  const dir = mkdtempSync(tmpdir() + '/hex-relro-');
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const array = /const char\s*\*\s*const (\w+)\[3\] __asm__\("unk_3000"\)/.exec(out.text)[1];
  execFileSync('cc',['-std=gnu11','-O2','-fstrict-aliasing','-x','c','-','-o',dir+'/check'],
    {input:out.text + '\nint main(void) { return __builtin_strcmp(pick(),"pear") || ' + array + '[0] != ' + array + '[2]; }'});
  execFileSync(dir+'/check');
  for (const change of [
    ({set}) => set(0x608,1026), ({set}) => set(0x608,0x100000403), ({set}) => set(0x618,0x3000),
    ({set}) => set(0x618,0x3009), ({set}) => set(0x610,0x1510), ({set}) => set(0x408,0x1640),
    ({buf}) => buf.fill(65,0x506,0x510), ({buf}) => { buf[68] = 6; },
    ({set}) => set(176,0), ({set}) => set(176 + 40,16), ({set}) => set(120 + 32,8),
  ]) {
    const image = relroStringsFixture();
    change(image);
    const bad = emit(image.buf);
    assert.ok(bad.unresolvedRelocations || bad.unresolvedUnkCount, String(change));
    assert.equal(bad.text,code);
  }
  for (const text of [code.replace('0x8','0x9'),code.replace('0x8','0x18'),
    code.replace('return *','*').replace('0x8);','0x8) = p;')]) {
    assert.equal(emit(relroStringsFixture().buf,text).text,text);
  }
});

test('REG-ELF-RODATA-ANCHOR uses the verified string without copying ELF headers', () => {
  const code = '#include <stdint.h>\nextern unsigned char unk_1000[];\nvoid* f(void)\n{\n    return (void*)((uint64_t)unk_1000 + 1280);\n}';
  const {buf,set} = relroStringsFixture();
  // Only map the suffix of the ADRP page. A readable page takes priority.
  set(64 + 8,0x400);
  set(64 + 16,0x1400);
  set(64 + 32,0x400);
  set(64 + 40,0x400);
  const emit = () => materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
  assert.doesNotMatch(emit().text, /unk_1500\[6\]/, 'do not truncate an escaped pointer at an interior NUL');
  set(Number(new DataView(buf.buffer).getBigUint64(40,true)) + 2 * 64 + 32, 6);
  const out = emit();
  assert.equal(out.unresolvedUnkCount,0);
  assert.match(out.text,/static const uint8_t unk_1500\[6\] = \{ 0x61, 0x70, 0x70, 0x6c, 0x65, 0x00 \}/);
  assert.doesNotMatch(out.text,/unk_1000|0x7f, 0x45/);
});

const qCopy = [
  '#include <stdint.h>',
  'static inline unsigned __int128 __hex_a64_load_q(const void* p) {',
  '    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;',
  '}',
].join('\n');

test('REG-ELF-RELRO-Q-COPY copies two complete pointer slots without reading the file image', () => {
  const code = qCopy + '\nextern unsigned char unk_3000[];\nunsigned __int128 f(void)\n{\n' +
    '    return __hex_a64_load_q((void*)((uint64_t)unk_3000 + 8));\n}';
  const emit = text => materializeIrV2UnkGlobals(text,{fileBytes:relroStringsFixture().buf,linkedImageStorage:true,autoWasm:true});
  assert.match(emit(code).text,/return __hex_a64_load_q\(&__hex_reloc_table_3000\[1\]\);/);
  for (const other of [code.replace('+ 8','+ 16'), code.replace('+ 8','+ 4'), code.replace('p, 16','p, 24')]) {
    assert.equal(emit(other).text,other);
  }
});

test('REG-ELF-RODATA-Q-ANCHOR keeps exactly 16 immutable bytes above an unmapped page prefix', () => {
  const code = qCopy + '\nextern unsigned char unk_1000[];\nunsigned __int128 f(void)\n{\n' +
    '    return __hex_a64_load_q((void*)((uint64_t)unk_1000 + 320));\n}';
  const emit = ({flags=4, bytes=16, text=code}={}) => {
    const payload = new Uint8Array(0x150 - 120);
    payload.fill(0x5a,0x140-120);
    const {buf} = buildMinimalElf64({payload,
      phdrs:[{flags,vaddr:0x1140,offset:0x140,filesz:bytes,memsz:16}],
      shdrs:[{},{type:3,isShstr:true},{name:'.rodata',type:1,flags:2,addr:0x1140,offset:0x140,size:16}]});
    new DataView(buf.buffer).setUint16(16,2,true);
    return materializeIrV2UnkGlobals(text,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
  };
  const out = emit();
  assert.equal(out.unresolvedUnkCount,0);
  assert.match(out.text,/static const uint8_t unk_1140\[16\]/);
  assert.equal(out.text.match(/0x5a/g)?.length,16);
  assert.match(out.text,/return __hex_a64_load_q\(unk_1140\);/);
  for (const opts of [{flags:6},{bytes:15},{text:code.replace('p, 16','p, 32')},{text:code.replace('+ 320','+ 321')}]) {
    assert.ok(emit(opts).unresolvedUnkCount);
  }
});

test('REG-ELF-RELRO-EXTENT requires a complete byte-string entry without overlapping objects', () => {
  const code = 'extern unsigned char unk_3000[];\nvoid* f(void)\n{\n    return *(void**)((uint8_t*)unk_3000 + 0x8);\n}';
  const emit = ({buf}) => materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true}).text;
  for (const options of [{flags:2,entsize:0}, {objects:[[0x1506,8]]},
    {objects:[[0x1504,7]]}, {entsize:2}]) {
    assert.equal(emit(relroStringsFixture(options)), code);
  }
  const interior = relroStringsFixture();
  interior.set(0x628,0x1507);
  assert.equal(emit(interior),code);
  // A read-only LOAD cannot fall back to a live writable binding. Do
  // not rebuild the rejected array via an ordinary relocation constructor.
  const snapshot = relroStringsFixture({flags:2,entsize:0});
  snapshot.buf[120 + 4] = 4;
  snapshot.set(120 + 40,0x1000);
  snapshot.set(Number(new DataView(snapshot.buf.buffer).getBigUint64(40,true)) + 3 * 64 + 8,2);
  assert.equal(emit(snapshot),code);
});

test('REG-ELF-ANCHOR-PREFIX an anchor requires an unresolved page and the start of the section', () => {
  const code = 'extern unsigned char unk_1000[];\nvoid* f(void)\n{\n    return (void*)((uint64_t)unk_1000 + 1280);\n}';
  const {buf,set} = relroStringsFixture({size:6});
  const emit = (text, fileBytes) => materializeIrV2UnkGlobals(text,{fileBytes,linkedImageStorage:true,autoWasm:true});
  const mapped = emit(code,buf.slice());
  assert.match(mapped.text,/static const uint8_t unk_1000\[/);
  assert.match(mapped.text,/return \(void\*\)\(\(uint64_t\)unk_1000 \+ 1280\);/);
  set(64 + 8,0x400);
  set(64 + 16,0x1400);
  set(64 + 32,0x400);
  set(64 + 40,0x400);
  const interior = code.replace('1280','1281');
  const out = emit(interior,buf);
  assert.equal(out.text,interior);
  assert.ok(out.unresolvedUnkCount);
});

for (const [name, bytes, offset] of [
  ['A', 'alpha\0beta\0\0gamma\0delta\0\0', 12],
  ['Bs', 'ABC\0\0\0\0\0DEF\0\0\0\0\0', 8],
]) test(`REG-ELF-RELRO-EXTENT ${name} cannot truncate an untyped target at its first NUL`, () => {
  const {buf,set} = relroStringsFixture({flags:2, entsize:0, size:bytes.length});
  buf.set(new TextEncoder().encode(bytes), 0x500);
  set(0x628, 0x1500 + offset);
  const code = 'extern unsigned char unk_3000[];\nvoid* f(void)\n{\n    return *(void**)((uint8_t*)unk_3000 + 0x8);\n}';
  const out = materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
  assert.equal(out.text, code);
  assert.ok(out.unresolvedUnkCount || out.unresolvedRelocations);
});

for (const [name, flags] of [['V',0x32], ['Ps',2]]) {
  test(`REG-ELF-ANCHOR-PREFIX ${name} preserves bytes before an interior pointer`, () => {
    const bytes = new TextEncoder().encode('0123456789abcdef\0');
    const {buf} = buildMinimalElf64({
      phdrs:[{flags:4, vaddr:0x420000, offset:0x1000, filesz:64, memsz:64}],
      payload:new Uint8Array(0x1040 - 120),
      shdrs:[{}, {type:3,isShstr:true}, {name:'.rodata',type:1,flags,entsize:flags === 2 ? 0 : 1,
        addr:0x420000,offset:0x1000,size:bytes.length}],
    });
    buf.set(bytes,0x1000);
    new DataView(buf.buffer).setUint16(16,2,true);
    const code = 'extern unsigned char unk_420000[];\nvoid* f(void)\n{\n    return (void*)((uint64_t)unk_420000 + 10);\n}';
    const out = materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
    assert.equal(out.unresolvedUnkCount,0);
    assert.match(out.text,/unk_420000\[64\]/);
    assert.match(out.text,/0x38, 0x39, 0x61/);
    assert.match(out.text,/return \(void\*\)\(\(uint64_t\)unk_420000 \+ 10\);/);
  });
}

for (const name of ['J','L','M','N']) {
  test(`REG-ELF-RELRO-LIVE ${name} retains live storage when no private table is proven`, () => {
    const pie = name === 'M';
    const record = name === 'J';
    const page = pie ? 0x20000 : 0x420000;
    const ident = 'unk_' + page.toString(16);
    const load = {flags:6,offset:0x1000,vaddr:page,filesz:0x1000,memsz:0x1000};
    const {buf} = buildMinimalElf64({
      phdrs:[load,...(name === 'N' ? [{...load,type:0x6474e552}] : [])],
      payload:new Uint8Array(0x2000),
      shstrtab:'\0.shstrtab\0.data.rel.ro\0.data\0',
      shdrs:[{}, {type:3,isShstr:true},
        {name:'.data.rel.ro',type:1,flags:3,addr:page,offset:0x1000,size:record ? 32 : 16},
        {name:'.data',type:1,flags:3,addr:page+32,offset:0x1020,size:8}],
    });
    new DataView(buf.buffer).setUint16(16,pie ? 3 : 2,true);
    const reads = record ? ['return *(uint64_t*)((uint8_t*)% + 0x10);','return *(uint64_t*)((uint8_t*)% + 0x18);']
      : ['return *(uint64_t*)((uint8_t*)% + 8);','return %;', 'return *(uint32_t*)((uint8_t*)% + 0x20);',
        '*(uint32_t*)((uint8_t*)% + 0x20) = v;'];
    for (const read of reads) {
      const code = 'extern unsigned char %[];\nuint64_t f(int v)\n{\n    ' + read + '\n}';
      const out = materializeIrV2UnkGlobals(code.replaceAll('%',ident),{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
      assert.equal(out.unresolvedRelocations,false,read);
      assert.equal(out.unresolvedUnkCount,0);
      assert.ok(out.text.includes('__hex_live_' + page.toString(16) + '[] __asm__("' + ident + '")'));
      assert.ok(out.text.includes(read.replace('%',ident)));
    }
  });
}

// REG-RELRO-LIVE-BOUNDARY: a .data.rel.ro array is not an oversized
// mutable buffer. Preserve live identity for a bounded PT_LOAD, then
// require evidence for every relocated slot beyond the backing limit.
test('REG-RELRO-LIVE-BOUNDARY keeps oversized tables on the verified relocation path', () => {
  const code = 'extern unsigned char unk_3000[];\nvoid* pick(void)\n{\n    return *(void**)((uint8_t*)unk_3000 + 8);\n}';
  const emit = (size, invalid = false) => {
    const {buf, set} = relroStringsFixture();
    set(64 + 56 + 40, size);
    if (invalid) set(0x608, 1026);
    return materializeIrV2UnkGlobals(code, {fileBytes:buf, linkedImageStorage:true, autoWasm:true});
  };
  assert.match(emit(65536).text, /__hex_live_3000/);
  assert.match(emit(65537).text, /__hex_reloc_table_3000/);
  const rejected = emit(65537, true);
  assert.ok(rejected.unresolvedRelocations || rejected.unresolvedUnkCount);
  assert.equal(rejected.text, code);
});

// REG-RELRO-PAGE-OFFSET: ADRP can name the page below the table.
// A duplicate slot must still invalidate the entire Q read.
test('REG-RELRO-PAGE-OFFSET checks both pointer slots at a nonzero table offset', () => {
  const code = qCopy + '\nextern unsigned char unk_3000[];\nunsigned __int128 f(void)\n{\n' +
    '    return __hex_a64_load_q((void*)((uint64_t)unk_3000 + 264));\n}';
  for (const duplicate of [false,true]) {
    const {buf,set} = relroStringsFixture();
    const sh = Number(new DataView(buf.buffer).getBigUint64(40,true)) + 3 * 64;
    set(sh + 16,0x3100);
    set(sh + 24,0x1100);
    for (let i = 0; i < 3; ++i) set(0x600 + i * 24,0x3100 + i * 8);
    if (duplicate) set(0x630,0x3108);
    const result = materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
    if (duplicate) assert.equal(result.text, code);
    else assert.match(result.text,/__hex_a64_load_q\(&__hex_reloc_table_3100\[1\]\)/);
  }
});

test('REG-RELRO-PAGE-OFFSET skips earlier unrelated tables for live BSS', () => {
  const load = {flags:6,offset:0x1000,vaddr:0x20000,filesz:0x1000,memsz:0x1000 + 100000};
  const {buf} = buildMinimalElf64({
    phdrs:[load,{...load,type:0x6474e552,memsz:0x1000}],
    payload:new Uint8Array(0x2000 - 64 - 112),
    shstrtab:'\0.shstrtab\0.data.rel.ro\0.bss\0',
    shdrs:[{}, {type:3,isShstr:true},
      {name:'.data.rel.ro',type:1,flags:3,addr:0x20000,offset:0x1000,size:24},
      {name:'.bss',type:8,flags:3,addr:0x21000,offset:0x2000,size:100000}],
  });
  for (const expr of ['((double*)unk_20000)[512]', '*((double*)unk_20000 + 512)',
    '*(double*)((uint8_t*)unk_20000 + 4096)', '*(double*)((uint64_t)unk_20000 + 4096)',
    '*(double*)((uint8_t*)unk_20000 + 4096 + ((i & 31) << 3))']) {
    const code = 'extern unsigned char unk_20000[];\ndouble f(uint64_t i)\n{\n    return ' + expr + ';\n}';
    const result = materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
    assert.match(result.text,/__hex_live_20000/,expr);
  }
});

// REG-RELRO-READ-RANGE: the first addend is not a lower bound when a
// later subtraction brings the load back to a duplicate relocation.
const fullQCopy = qCopy.replace('static inline','#ifndef HEX_A64_Q_COPY\n#define HEX_A64_Q_COPY\nstatic inline') +
  '\nstatic inline void __hex_a64_store_q(void* p, unsigned __int128 v) {\n    __builtin_memcpy(p, &v, 16);\n}\n#endif';

const placeholder = 'extern unsigned char unk_1000[];';
const placeholderRead = 'uint64_t f(void) { return ((uint64_t*)unk_1000)[1]; }';
function emitPlaceholder(prefix) {
  return materializeIrV2UnkGlobals('#include <stdint.h>\n' + prefix + '\n' + placeholderRead, {
    autoWasm:true, sections:[{name:'.rodata', address:0x1000n, size:256}],
    readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
}

test('R2-2: preserve extern lookalikes in comments, macro bodies and local scopes', () => {
  for (const prefix of ['/*\n' + placeholder + ' // \\\n*/', '/*\n' + placeholder + '\n*/',
    '// note \\\n' + placeholder, '// note \\\r\n' + placeholder + ' // \\\r\nstill hidden',
    '#define DECL \\\n  ' + placeholder, placeholder + '\nvoid g(void) {\n  ' + placeholder + '\n}']) {
    const out = emitPlaceholder(prefix);
    assert.ok(out.text.includes(prefix + '\n'), prefix);
    assert.ok(out.text.endsWith(placeholderRead), prefix);
    if (prefix.includes('void g')) assert.doesNotMatch(out.text, /static const uint8_t unk_1000/);
    else assert.match(out.text, /static const uint8_t unk_1000\[/);
  }
  const spliced = emitPlaceholder(placeholder + ' /* // */ // c\\\nstatic char hidden;\\\nmore hidden');
  assert.doesNotMatch(spliced.text, /extern unsigned|hidden/);
  assert.ok(spliced.text.endsWith(placeholderRead));
});

test('R2-2 / R2-4: helpers and continued macro braces do not hide top-level externs', () => {
  for (const prefix of [fullQCopy.slice(fullQCopy.indexOf('#ifndef')), '#define LBRACE \\\n  {', '#define LBRACE \\\r\n  { \\\r\n  {']) {
    const out = emitPlaceholder(prefix + '\n' + placeholder);
    assert.ok(out.text.includes(prefix), prefix);
    assert.doesNotMatch(out.text, /extern unsigned/);
    assert.match(out.text, /static const uint8_t unk_1000\[/);
    assert.ok(out.text.endsWith(placeholderRead));
  }
});

test('R2-3: remove only complete placeholder lines and compile the resulting C', async () => {
  const {execFileSync} = await import('node:child_process');
  const compilers = requireCCompilers();
  for (const prefix of ['/* c */ ' + placeholder, '/* a */ /* b */ ' + placeholder + ' /* c */ // /*',
      placeholder + ' /*\ncomment */', '/* comment\n*/ ' + placeholder]) {
    const out = emitPlaceholder(prefix);
    for (const cc of compilers) {
      execFileSync(cc, ['-std=c11','-Werror','-fsyntax-only','-x','c','-'], {input:out.text});
    }
    if (prefix.includes('\n')) {
      assert.ok(out.text.includes(prefix));
      assert.doesNotMatch(out.text, /static const uint8_t unk_1000/);
    } else {
      assert.doesNotMatch(out.text, /extern unsigned/);
      assert.match(out.text, /static const uint8_t unk_1000\[/);
    }
  }
});

test('R3-2: an earlier comment owns the closing delimiter before an extern', async () => {
  const {execFileSync} = await import('node:child_process');
  const prefix = '/* open\n/* inner */ ' + placeholder;
  const out = emitPlaceholder(prefix);
  assert.equal(out.text, '#include <stdint.h>\n' + prefix + '\n' + placeholderRead);
  for (const cc of requireCCompilers()) {
    execFileSync(cc, ['-std=c11','-fsyntax-only','-x','c','-'], {input:out.text});
  }
  for (const fake of ['const char *s = "/*";', "int c = '/*';", '// note \\\n/*']) {
    const live = emitPlaceholder(fake + '\n/* c */ ' + placeholder);
    assert.doesNotMatch(live.text, /extern unsigned/);
    assert.match(live.text, /static const uint8_t unk_1000\[/);
  }
});

test('R3-3: insert storage after complete directives and typedefs', async () => {
  const {execFileSync} = await import('node:child_process');
  const compilers = requireCCompilers();
  const early = materializeIrV2UnkGlobals(placeholder + '\n#include <stdint.h>\n' + placeholderRead, {
    autoWasm:true, sections:[{name:'.rodata', address:0x1000n, size:256}],
    readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
  assert.ok(early.text.startsWith('#include <stdint.h>\n'));
  assert.match(early.text, /static const uint8_t unk_1000\[/);
  for (const prefix of ['#define A 1 /*\ncomment */', 'typedef struct {\n  int x;\n} S;',
      'typedef struct\n{\n  struct { int x; } y; /* } */\n}\nS;', '#define A \\\n  1 /*\ncomment */']) {
    const out = emitPlaceholder(prefix + '\n' + placeholder);
    assert.ok(out.text.startsWith('#include <stdint.h>\n' + prefix + '\n'), prefix);
    assert.doesNotMatch(out.text, /extern unsigned/);
    assert.match(out.text, /static const uint8_t unk_1000\[/);
    for (const cc of compilers) execFileSync(cc, ['-std=c11','-Werror','-fsyntax-only','-x','c','-'], {input:out.text});
  }
});

test('R3-4: typed and same-line block externs preclude conflicting static storage', async () => {
  const {execFileSync} = await import('node:child_process');
  const compilers = requireCCompilers();
  for (const local of ['void g(void) { ' + placeholder + ' (void)unk_1000[0]; }',
      'void g(void) { int x; extern uint8_t unk_1000[]; }', 'void g(void) {\n  extern uint8_t unk_1000[];\n}']) {
    const prefix = placeholder + '\n' + local;
    const out = emitPlaceholder(prefix);
    assert.equal(out.text, '#include <stdint.h>\n' + prefix + '\n' + placeholderRead);
    for (const cc of compilers) execFileSync(cc, ['-std=c11','-Werror','-fsyntax-only','-x','c','-'], {input:out.text});
  }
});

function emitAdjacentRead(expr, engine, assign = false) {
  const {buf,set} = relroStringsFixture({bss:true});
  const sh = Number(new DataView(buf.buffer).getBigUint64(40,true)) + 3 * 64;
  set(sh + 16,0x3100);
  set(sh + 24,0x1100);
  for (let i = 0; i < 3; ++i) set(0x600 + i * 24,0x3100 + i * 8);
  set(0x630,0x3108);
  const code = (expr.includes('load_q') ? fullQCopy + '\n' : '#include <stdint.h>\n') +
    'extern unsigned char unk_3000[];\n' + (expr.includes('load_q') ? 'unsigned __int128' :
      expr.startsWith('*(void**') ? 'void*' : 'uint64_t') + ' f(uint64_t i)\n{\n    ' +
    (assign ? 'uint64_t v;\n    v = ' + expr + ';\n    return v' : 'return ' + expr) + ';\n}';
  const result = materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,...engine});
  return {code,result};
}

for (const engine of [{autoWasm:true},{_engine:'wasm'}]) {
  const mode = engine.autoWasm ? 'automatic WASM' : 'interactive WASM';
  test('REG-EXTENT-DEFINITION materializes reads despite comments and literals in ' + mode, () => {
    for (const body of ['uint64_t f(void) { /* unk_1000[0] */ return ((uint64_t*)unk_1000)[1]; }',
      'uint64_t f(void) { puts("unk_1000 = 1"); return ((uint64_t*)unk_1000)[1]; }',
      'uint8_t f(void) { return unk_1000[1]; }']) {
      const source = 'extern unsigned char unk_1000[];\n' + body;
      const out = materializeIrV2UnkGlobals(source, {...engine,
        sections:[{name:'.rodata', address:0x1000n, size:256}],
        readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
      assert.equal(out.unresolvedUnkCount, 0, body);
      assert.doesNotMatch(out.text, /extern unsigned char unk_1000/, body);
      assert.match(out.text, /static const uint8_t unk_1000\[\d+\] = \{\s*0xab, 0xab/, body);
      assert.ok(out.text.includes(body), body);
    }
  });
  test('NEW-3 / NEW-5: formatting, comments and local declarations leave global storage visible in ' + mode, () => {
    const decl = 'extern unsigned char unk_1000[];';
    const read = 'uint64_t f(void) { return ((uint64_t*)unk_1000)[1]; }';
    for (const prefix of [decl + '\r\n', decl + ' \t\n', '  ' + decl + '\n', decl + ' /* c */\n',
      '\t' + decl + ' // c\r\n', '// comment \\\nstatic char unk_1000[1];\n',
      decl + ' // c\\\r\nstatic char unk_1000[1];\r\n',
      'struct S {\n  uint64_t unk_1000;\n};\n', 'void g(void) {\n  uint64_t unk_1000 = 0;\n}\n']) {
      const source = prefix + read;
      const out = materializeIrV2UnkGlobals(source, {...engine,
        sections:[{name:'.rodata', address:0x1000n, size:256}],
        readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
      assert.equal(out.unresolvedUnkCount, 0, source);
      assert.doesNotMatch(out.text, /extern unsigned char unk_1000/, source);
      if (prefix.includes(decl)) assert.doesNotMatch(out.text, /static char unk_1000/);
      assert.match(out.text, /static const uint8_t unk_1000\[\d+\] = \{\s*0xab, 0xab/, source);
      assert.ok(out.text.includes(read), source);
      assert.equal(out.text.split('\n').length - source.split('\n').length, out.addedLines);
    }
  });
  test('R2-1: selected lvalues can reach RELRO and require full rodata in ' + mode, () => {
    const slot = '((uint64_t*)unk_3000)[512]';
    for (const operand of [slot, '*(uint64_t*)((uint8_t*)unk_3000 + 4096)']) {
      for (const selector of ['_Generic(0, int: ' + operand + ')',
        '__builtin_choose_expr(1, ' + operand + ', *(uint64_t*)0)',
        '_Generic(0, int: _Generic(0, int: ' + operand + '))']) {
        const expr = '*(uint64_t*)(&' + selector + ' - 479)';
        const {code,result} = emitAdjacentRead(expr, engine);
        assert.equal(result.text, code, expr);
        assert.ok(result.unresolvedUnkCount || result.unresolvedRelocations, expr);
        const ro = materializeIrV2UnkGlobals(code, {...engine,
          sections:[{name:'.rodata', address:0x3000n, size:5120}],
          readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
        assert.match(ro.text, /static const uint8_t unk_3000\[5120\]/, expr);
        assert.equal(ro.text.match(/0xab/g)?.length, 5120);
      }
    }
    for (const expr of ['i ? ' + slot + ' : 0', 'g(0, ' + slot + ')']) {
      assert.match(emitAdjacentRead(expr,engine).result.text, /__hex_live_3000/, expr);
    }
  });
  test('R3-1: GNU lvalues can reach RELRO and require full rodata in ' + mode, () => {
    const slot = '((uint64_t*)unk_3000)[512]';
    const extended = '__extension__ ' + slot;
    for (const operand of [extended, '(' + extended + ')', '__extension__ *(uint64_t*)((uint8_t*)unk_3000 + 4096)',
        '_Generic(0, int: ' + extended + ')', '__builtin_choose_expr(1, ' + extended + ', *(uint64_t*)0)',
        '__real__ ' + slot, '__real ' + slot, '(__real ' + slot + ')',
        '__real *(uint64_t*)((uint8_t*)unk_3000 + 4096)', '_Generic(0, int: __real ' + slot + ')',
        '__imag ' + slot, '({ ' + slot + '; })', '( /* c */ { 0; ' + extended + '; })']) {
      const expr = '*(uint64_t*)(&' + operand + ' - 479)';
      const {code,result} = emitAdjacentRead(expr,engine);
      assert.equal(result.text, code, expr);
      assert.ok(result.unresolvedUnkCount || result.unresolvedRelocations, expr);
      const ro = materializeIrV2UnkGlobals(code, {...engine,
        sections:[{name:'.rodata', address:0x3000n, size:5120}],
        readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
      assert.match(ro.text, /static const uint8_t unk_3000\[5120\]/, expr);
      assert.equal(ro.text.match(/0xab/g)?.length, 5120);
    }
    for (const expr of [slot, '__builtin_bswap64(' + slot + ')', 'g(' + slot + ')', 'f_real(' + slot + ')', '((uint64_t){' + slot + '})'])
      assert.match(emitAdjacentRead(expr,engine).result.text, /__hex_live_3000/, expr);
  });
  test('NEW-1 / NEW-2: aggregate members and GNU address expressions need full rodata in ' + mode, () => {
    for (const body of [
      'uint64_t f(void) { return ((struct { int *p; uint64_t v[512]; } *)unk_2000)[0].v[500]; }',
      'const void *f(void) { return (const void *)(__extension__ &((uint64_t*)unk_2000)[3]); }',
    ]) {
      const out = materializeIrV2UnkGlobals('extern unsigned char unk_2000[];\n' + body, {...engine,
        sections:[{name:'.rodata', address:0x2000n, size:5120}],
        readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
      assert.equal(out.unresolvedUnkCount, 0);
      assert.match(out.text, /static const uint8_t unk_2000\[5120\]/);
      assert.equal(out.text.match(/0xab/g)?.length, 5120);
    }
  });
  test('NEW-1 / NEW-2: member access and unary address operators can reach the relocated table in ' + mode, () => {
    const slot = '((uint64_t*)unk_3000)[512]';
    for (const expr of [
      '((struct { int *p; uint64_t v[64]; } *)unk_3000)[0].v[32]',
      '((union { void *p; uint64_t v[64]; } *)unk_3000)[0].v[33]',
      '(*(struct { int *p; uint64_t v[64]; } *)((uint64_t)unk_3000 + 248)).v[1]',
      '(*(struct { int *p; uint64_t v[64]; } *)((uint8_t*)unk_3000 + 248)).v[1]',
      '*(uint64_t*)(__extension__ &' + slot + ' - 479)',
      '*(({ uint64_t *p[] = { [0] &' + slot + ' }; p[0]; }) - 479)',
      '*(uint64_t*)(({ [[]] &' + slot + '; }) - 479)',
    ]) {
      const {code,result} = emitAdjacentRead(expr, engine);
      assert.equal(result.text, code, expr);
      assert.ok(result.unresolvedUnkCount || result.unresolvedRelocations, expr);
    }
    assert.match(emitAdjacentRead('tab[i] & ' + slot, engine).result.text, /__hex_live_3000/);
  });
  test('REG-EXTENT-ADDRESS copies all escaped rodata in ' + mode, () => {
    for (const type of ['const void *', 'unsigned char *']) {
      const source = 'extern unsigned char unk_2000[];\n' + type + 'f(void) { return (' +
        type + ')&((uint64_t *)unk_2000)[3]; }';
      const out = materializeIrV2UnkGlobals(source, {...engine,
        sections:[{name:'.rodata', address:0x2000n, size:5120}],
        readBytes:(_, n) => new Uint8Array(n).fill(0xab)});
      assert.equal(out.unresolvedUnkCount, 0);
      assert.match(out.text, /static const uint8_t unk_2000\[5120\]/);
      assert.equal(out.text.match(/0xab/g)?.length, 5120);
    }
  });
  test('REG-EXTENT-ADDRESS rejects escaped slots above the relocated table in ' + mode, () => {
    const slot = '((uint64_t*)unk_3000)[512]';
    for (const expr of [
      ...['unsigned char *', 'const uint8_t *', 'unsigned long', 'uint8_t * const'].map(
        type => '*(uint64_t*)((' + type + ')&' + slot + ' - 3832)'),
      '*(uint64_t*)(&\\\n' + slot + ' - 479)',
      '*(uint64_t*)(&\\\n*(uint64_t*)((uint8_t*)unk_3000 + 4096) - 479)',
      'sizeof &' + slot,
    ]) {
      const {code,result} = emitAdjacentRead(expr,engine);
      assert.equal(result.text,code,expr);
      assert.ok(result.unresolvedUnkCount || result.unresolvedRelocations,expr);
    }
  });
  test('REG-RELRO-READ-RANGE checks the complete address expression in ' + mode, () => {
    for (const expr of ['*(uint64_t*)((uint8_t*)unk_3000 + 4096 - 3832)',
      '*(uint64_t*)((uint8_t*)unk_3000 + 4096 - ((i & 479) << 3))',
      '__hex_a64_load_q((void*)((uint64_t)unk_3000 + 4096 - 3832))',
      '((double*)unk_3000)[512] + ((double*)unk_3000)[33]',
      '*(uint64_t*)((uint64_t)unk_3000 + 248 + 16)']) {
      const {code,result} = emitAdjacentRead(expr,engine);
      assert.equal(result.text,code,expr);
      assert.ok(result.unresolvedUnkCount || result.unresolvedRelocations,expr);
    }
  });
  test('REG-RELRO-READ-RANGE uses the proven exclusive read end in ' + mode, () => {
    for (const expr of ['*(uint64_t*)((uint64_t)unk_3000 + 248)', '((uint64_t*)unk_3000)[31]']) {
      assert.match(emitAdjacentRead(expr,engine).result.text,/__hex_live_3000/,expr);
    }
    const q = '__hex_a64_load_q((void*)((uint64_t)unk_3000 + 248))';
    const {code,result} = emitAdjacentRead(q,engine);
    assert.equal(result.text,code);
  });
  test('REG-RELRO-READ-RANGE checks every offset including unlisted references in ' + mode, () => {
    for (const expr of ['((uint64_t*)unk_3000)[512] + (uintptr_t)((void**)unk_3000)[33]',
      '((uint64_t*)unk_3000)[512] + ((uint64_t*)unk_3000)[33U]',
      '*(uint64_t*)((uint8_t*)unk_3000 + 240 + 24)',
      '*(uint64_t*)((uintptr_t)unk_3000 + 264)',
      '(unsigned __int128)__hex_a64_load_q((void*)((uint64_t)unk_3000 + 248))',
      '__hex_a64_load_q((void*)((uint64_t)unk_3000 + 8 + 256))',
      '*(uint64_t*)((uint8_t*)unk_3000 + 8 + ((i & 63) << 3))']) {
      const {code,result} = emitAdjacentRead(expr,engine);
      assert.equal(result.text,code,expr);
    }
  });
  test('REG-RELRO-READ-RANGE retains byte-offset loads into BSS in ' + mode, () => {
    for (const expr of ['*(uint64_t*)((uint8_t*)unk_3000 + 0x1000)',
      '*(uint64_t*)((uintptr_t)unk_3000 + 4096)',
      '(unsigned __int128)__hex_a64_load_q((void*)((uint64_t)unk_3000 + 4096))',
      '*(void**)((uint8_t*)unk_3000 + 4096)', '__hex_a64_load_q((void*)((uint64_t)unk_3000 + 4096))']) {
      assert.match(emitAdjacentRead(expr,engine).result.text,/__hex_live_3000/,expr);
    }
    assert.match(emitAdjacentRead('*(uint64_t*)((uint8_t*)unk_3000 + 4096)',engine,true).result.text,/__hex_live_3000/);
  });
  test('REG-RELRO-READ-RANGE proves multiple BSS reads in ' + mode, () => {
    const expr = '((double*)unk_3000)[512] + ((double*)unk_3000)[513]';
    assert.match(emitAdjacentRead(expr,engine).result.text,/__hex_live_3000/);
  });
}

// #10308: the loader reads PT_DYNAMIC through its mapped VA, not an
// independent file-offset copy. Never use unverified metadata to promise BSS.
function bssDynamicFixture() {
  const { buf, d } = localBssFixture();
  const ph = 64 + 2 * 56;
  const sh = Number(d.getBigUint64(40, true));
  const put = (at, n) => d.setBigUint64(at, BigInt(n), true);
  d.setUint16(56, 3, true);
  d.setUint32(ph, 2, true);
  put(ph + 8, 0x1a0); put(ph + 16, 0x1a0); put(ph + 32, 64); put(ph + 40, 64);
  put(sh + 5 * 64 + 16, 0x180);
  [7, 0x180, 8, 24, 9, 24, 0, 0].forEach((v,i) => put(0x1a0 + i*8, v));
  return {buf, d, put, ph, sh};
}

test('PR10308-BSS-DYNAMIC certifies only a uniquely and completely mapped dynamic table', async () => {
  const { wasmElfLocalBssSizes } = await import('../js/core/hex-engine-bridge.js');
  const query = ({buf}) => wasmElfLocalBssSizes(buf, [0x20060n], {engineOnly:true}).get(0x20060n);
  assert.equal(query(bssDynamicFixture()), 1024, 'ordinary verified RELA outside BSS');
  const reordered = bssDynamicFixture();
  [9, 24, 7, 0x180, 8, 24, 0, 0].forEach((v,i) => reordered.put(0x1a0 + i*8, v));
  assert.equal(query(reordered), 1024, 'unique tags may appear in another order');
  // Zero is a legitimate metadata value, not a sentinel for "unseen".
  // A repeated recognized tag must never select one of multiple tables.
  for (const pairs of [
    [7, 0, 7, 0x180, 8, 24, 9, 24],
    [7, 0x180, 7, 0, 8, 24, 9, 24],
    [7, 0x180, 8, 0, 8, 24, 9, 24],
    [7, 0x180, 8, 24, 8, 0, 9, 24],
  ]) {
    const f = bssDynamicFixture();
    f.put(f.ph + 32, 80); f.put(f.ph + 40, 80);
    [...pairs, 0, 0].forEach((v,i) => f.put(0x1a0 + i*8, v));
    assert.equal(query(f), undefined, 'repeated tags: ' + pairs.join(','));
  }

  for (const [name, mutate] of [
    ['offset points at unrelated DT_NULL bytes', ({ph,put}) => {
      // The runtime table still advertises an unmapped relocation range.
      put(0x1a8, 0x9900); put(ph + 8, 0x280);
    }],
    ['partial file backing', ({put}) => put(64 + 32, 0x1df)],
    ['p_filesz exceeds p_memsz', ({ph,put}) => put(ph + 40, 63)],
    ['virtual end overflows', ({ph,put}) => put(ph + 16, 0xfffffffffffffff0n)],
    ['another LOAD overlaps the tail', ({ph,put,d}) => {
      const alias = ph + 56;
      d.setUint16(56, 4, true); d.setUint32(alias, 1, true);
      put(alias + 8, 0x1c0); put(alias + 16, 0x1c0);
      put(alias + 32, 16); put(alias + 40, 16); put(alias + 48, 1);
    }],
  ]) {
    const f = bssDynamicFixture();
    mutate(f);
    assert.equal(query(f), undefined, name);
  }
});

test('PR10308-BSS-PACKED refuses unmodeled AArch64 packed-relocation metadata', async () => {
  const { wasmElfLocalBssSizes } = await import('../js/core/hex-engine-bridge.js');
  const query = buf => wasmElfLocalBssSizes(buf, [0x20060n], {engineOnly:true}).get(0x20060n);
  for (const tag of [0x70000011, 0x70000012, 0x70000013]) {
    const {buf,put} = bssDynamicFixture();
    put(0x1a0,tag); put(0x1a8,8); put(0x1b0,0);
    assert.equal(query(buf), undefined, 'dynamic tag ' + tag.toString(16));
  }
  // The section may be present without any PT_DYNAMIC metadata.
  const {buf, d} = localBssFixture();
  d.setUint32(Number(d.getBigUint64(40,true)) + 5 * 64 + 4, 0x70000004, true);
  assert.equal(query(buf), undefined, 'unmodeled AArch64 packed section');
});

test('PR10308-BSS-CLEANUP publishes sizes only after scratch teardown succeeds', async t => {
  const { wasmElfLocalBssSizes } = await import('../js/core/hex-engine-bridge.js');
  const { resetHexEngineForTest } = await import('../js/core/hex-engine-wasm.js');
  const {buf} = localBssFixture();
  const Native = WebAssembly.Instance;
  let afterQuery = false, failCleanup = false, cleans = 0;
  t.mock.method(WebAssembly, 'Instance', function(module, imports) {
    const ex = new Native(module, imports).exports;
    return {exports: {...ex,
      hex_engine_elf_local_bss_sizes(_image, _size, rows) {
        afterQuery = true;
        new DataView(ex.memory.buffer).setBigUint64(rows, 1024n, true);
        return 0;
      },
      hex_engine_scratch_reset() {
        if (afterQuery) {
          afterQuery = false;
          ++cleans;
          if (failCleanup) throw new WebAssembly.RuntimeError('test teardown failed');
        }
        return ex.hex_engine_scratch_reset();
      },
    }};
  });
  t.after(() => resetHexEngineForTest());
  const query = opts => wasmElfLocalBssSizes(buf, [0x20060n], opts);
  for (const mode of [{}, {autoWasm:true}, {engineOnly:true}]) {
    resetHexEngineForTest(); failCleanup = false;
    assert.equal(query(mode).get(0x20060n), 1024);
    failCleanup = true;
    if (mode.autoWasm || mode.engineOnly)
      assert.throws(() => query(mode), {code:'AUTO_WASM_REQUIRED', operation:'hex_engine_elf_local_bss_sizes'});
    else assert.equal(query(mode), null);
  }
  assert.equal(cleans, 6);
});

test('PR10308-RELRO-PACKED excludes unverified packed writes to linked tables and their targets', () => {
  const code = 'extern unsigned char unk_3000[];\nvoid* f(void)\n{\n    return *(void**)((uint8_t*)unk_3000 + 8);\n}';
  const emit = buf => materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
  for (const tag of [0x70000011,0x70000012,0x70000013,'section']) {
    const {buf,set} = relroStringsFixture();
    const d = new DataView(buf.buffer);
    if (tag === 'section') {
      const sh = Number(d.getBigUint64(40,true));
      d.setUint32(sh + 5*64 + 4,0x70000004,true);
    } else {
      // Keep the ordinary RELA trio intact and add another loader format.
      set(64 + 3*56 + 32,80); set(64 + 3*56 + 40,80); set(0x430,tag); set(0x438,8);
    }
    const result = emit(buf);
    assert.equal(result.text,code,String(tag));
    assert.ok(result.unresolvedUnkCount || result.unresolvedRelocations);
  }
});

test('PR10308-RELRO-OWNER separately compiled readers observe the same source pointer', async t => {
  const {execFileSync} = await import('node:child_process');
  const {mkdtempSync,writeFileSync,rmSync} = await import('node:fs');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(),'hex-relro-owner-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const {buf} = relroStringsFixture();
  // Equal bytes at two different original addresses must not merge.
  buf.set(new TextEncoder().encode('pears\0pears\0'),0x500);
  const file = (name, contents) => { const path=join(dir,name); writeFileSync(path,contents); return path; };
  const reader = (name, offset) => {
    const code = '#include <stdint.h>\nextern unsigned char unk_3000[];\nvoid* ' + name +
      '(void)\n{\n    return *(void**)((uint8_t*)unk_3000 + ' + offset + ');\n}';
    const out = materializeIrV2UnkGlobals(code,{fileBytes:buf,linkedImageStorage:true,autoWasm:true});
    assert.equal(out.unresolvedUnkCount,0);
    assert.equal(out.unresolvedRelocations,false);
    return file(name + '.c', out.text);
  };
  const units = [reader('pick',8), reader('again',8), reader('different',0)];
  const probe = file('main.c','#include <string.h>\nextern void *pick(void), *again(void), *different(void);\n' +
    'int main(void) { return pick() != again() || pick() == different() || strcmp(pick(), "pears") || strcmp(different(), "pears"); }');
  const compilers = requireCCompilers(), exe = join(dir,'run');
  const compileAndRun = inputs => {
    for (const cc of compilers) {
      for (const opt of ['-O0','-O2']) {
        execFileSync(cc, ['-std=gnu11',opt,'-Wall','-Werror',...inputs,'-o',exe]);
        execFileSync(exe);
      }
    }
  };
  compileAndRun([...units,probe]);
  // A real owner of this linked image, when supplied, wins over a cold initializer.
  const owner = file('owner.c','const char fruit[] = "source";\n' +
    'const char *const linked[3] __asm__("unk_3000") = {fruit,fruit,fruit};');
  const live = file('live.c','#include <string.h>\nextern const char fruit[];\nextern void *pick(void), *again(void);\n' +
    'int main(void) { return pick() != fruit || again() != fruit || strcmp(pick(), "source"); }');
  compileAndRun([...units,owner,live]);
});

test('REG-RELRO-Q-WORKER: automatic mode 6 distinguishes BSS from a partial RELRO overlap', async t => {
  const { createEngineClient } = await import('../js/platform/engine-worker-client.js');
  const { decompileOffThread } = await import('../js/platform/decompile-rpc.js');
  const client = createEngineClient({maxWorkers:1});
  t.after(() => client.dispose());

  // The writable mapping exceeds 64 KiB. Only a proven read interval can
  // exclude the preceding .data.rel.ro table and retain the live binding.
  const run = ldr => {
    const {buf} = buildMinimalElf64({
      payload:new Uint8Array(0x1180),
      phdrs:[{flags:5,vaddr:0x1000,filesz:0x210,memsz:0x210},
        {flags:6,vaddr:0x3000,offset:0x1000,filesz:0x180,memsz:0x10180}],
      shstrtab:'\0.shstrtab\0.data.rel.ro\0.bss\0',
      shdrs:[{}, {type:3,isShstr:true},
        {name:'.data.rel.ro',type:1,flags:3,addr:0x3108,offset:0x1108,size:24},
        {name:'.bss',type:8,flags:3,addr:0x3180,offset:0x1180,size:0x10000}],
    });
    // ADRP x8, 0x3000; LDR q1, [x8, #offset]; FMOV x0, d1; RET.
    const words = [0xd0000008, ldr, 0x9e660020, 0xd65f03c0];
    const view = new DataView(buf.buffer);
    const instructions = words.map((word, row) => {
      view.setUint32(0x200 + row * 4, word, true);
      return {word, row, address:0x1200n + BigInt(row * 4)};
    });
    return decompileOffThread({arch:'arm64', instructions}, {
      autoWasm:true, engineOnly:true, fileBytes:buf, addr:0x1200n, name:'read_low',
    }, {client});
  };

  const bss = await run(0x3dc06101); // [0x3180, 0x3190)
  assert.ok(bss.budget?.used > 0, 'the worker accounted for the decompile RPC');
  assert.equal(bss.engine, 'wasm');
  assert.match(bss.pseudocode, /__hex_live_3000\[\] __asm__\("unk_3000"\)/);
  assert.match(bss.pseudocode, /__hex_a64_load_q\(.*unk_3000 \+ 384\)/);
  // Although FMOV consumes only D1, LDR Q1 reads both halves, including
  // the unverified slot at 0x3108. Automatic mode must refuse this body.
  await assert.rejects(run(0x3dc04101), { // [0x3100, 0x3110)
    code:'AUTO_WASM_REQUIRED', domain:'decompile', operation:'wasm_rejected',
  });
});

// REG-ELF-LOADER-TABLES. AArch64 ADRP x8,0x420000 / LDR w0,[x8] / RET.
// Deliberately use different load biases for the metadata and data pages.
function loaderTableImage({tags = [], stripped = false, section = 0, allocated = true,
  entries = [0x420000, 999, 0]} = {}) {
  const words = Uint32Array.of(0x90000108, 0xb9400100, 0xd65f03c0);
  const phdrs = [{flags:5,vaddr:0x400000,filesz:0x800,memsz:0x800},
    {flags:4,vaddr:0x420000,offset:0x1000,filesz:0x500,memsz:0x500}];
  if (tags.length) phdrs.push({type:2,vaddr:0x400400,offset:0x400,filesz:0x100,memsz:0x100});
  const {buf} = buildMinimalElf64({
    phdrs, payload:new Uint8Array(0x1500 - 64 - phdrs.length * 56),
    shstrtab:'\0.shstrtab\0.rodata\0.rela.rodata\0.relr.dyn\0.text\0',
    shdrs:[{}, {type:3,isShstr:true}, {type:1,name:'.rodata',flags:2,addr:0x420000,offset:0x1000,size:0x500},
      {type:1,name:'.text',flags:6,addr:0x400300,offset:0x300,size:12},
      ...(section ? [{type:section,name:section === 19 ? '.relr.dyn' : '.rela.rodata',
        flags:allocated ? 2 : 0, addr:allocated ? 0x400600 : 0, offset:0x600, size:entries.length * 8,
        entsize:section === 19 ? 8 : 24, info:2}] : [])],
  });
  const d = new DataView(buf.buffer);
  const put = (p,n) => d.setBigUint64(p,BigInt(n),true);
  if (stripped) {
    put(40,0);
    d.setUint16(60,0,true);
    d.setUint16(62,0,true);
  }
  buf.set(new Uint8Array(words.buffer),0x300);
  tags.forEach((n,i) => put(0x400 + 8*i,n));
  entries.forEach((n,i) => put(0x600 + 8*i,n));
  put(0x1000,42);
  const read = (offset = 0) => materializeIrV2UnkGlobals(
    'uint32_t f(void) { return *(uint32_t *)unk_' + (0x420000 + offset).toString(16) + '; }', {fileBytes:buf});
  const decompile = () => wasmDecompileArm64Function({
    words,baseAddr:0x400300n,funcName:'read_word',fileBytes:buf,autoWasm:true,engineOnly:true,
  });
  return {read,decompile,put,buf};
}

const relaTags = [7,0x400600,8,24,9,24];
const relrTags = [36,0x400600,35,24,37,8];
for (const [name, options] of [
  ['SHT_RELR', {section:19}], ['DT_RELR stripped', {stripped:true,tags:relrTags}],
  ['SHT_RELR + DT_RELR', {section:19,tags:relrTags}],
]) test('REG-ELF-LOADER-TABLES ' + name + ' decodes direct and consecutive bitmap entries', () => {
  const image = loaderTableImage({...options,entries:[0x420000,(1n << 63n) | 3n,5]});
  for (const offset of [0,8,504,520]) {
    assert.equal(image.read(offset).unresolvedRelocations,true,String(offset));
    assert.equal(image.read(offset).addedLines,0);
  }
  for (const gap of [16,496,512,528]) assert.ok(image.read(gap).addedLines > 0,String(gap));
  assert.equal(image.decompile(),null);
});

for (const [name,tags] of [['RELA',relaTags],['REL',[17,0x400600,18,16,19,16]],
  ['JMPREL',[23,0x400600,2,24,20,7]],['JMPREL/REL',[23,0x400600,2,16,20,17]]]) {
  test('REG-ELF-LOADER-TABLES sectionless DT_' + name + ' rejects a loader write', () => {
    const image = loaderTableImage({tags,stripped:true,entries:[0x420000,1027,0x400300]});
    assert.equal(image.read().unresolvedRelocations,true);
    assert.equal(image.read().addedLines,0);
    assert.ok(image.read(8).addedLines > 0);
    assert.equal(image.decompile(),null);
  });
}

// Symbol 1 describes a 64-byte object. Bytes just past the two-entry
// table look like a third symbol with st_size = 8 (e.g. version data).
function sectionlessCopy(bounds, str = 0x780) {
  const image = loaderTableImage({stripped:true,tags:[...relaTags,6,0x400700,11,24,5,0x400000+str,10,16,...bounds],
    entries:[0x420000,(1n << 32n) | 1024n,0]});
  image.put(0x718,0x1100000001n);
  image.put(0x720,0x420000);
  image.put(0x728,64);
  image.put(0x740,8);
  image.buf.set(new TextEncoder().encode('\0object\0'),str);
  image.put(0x680,(2n << 32n) | 1n); // SysV hash: one bucket, two chains
  image.put(0x688,1);
  return image;
}

const copyHash = [4,0x400680], copySize = [39,48];
for (const [name, bounds] of [['DT_HASH',copyHash], ['DT_SYMTABSZ',copySize], ['both',[...copyHash,...copySize]]]) {
  test('REG-ELF-LOADER-TABLES PT_DYNAMIC resolves COPY size without section headers via ' + name, () => {
    const image = sectionlessCopy(bounds);
    assert.equal(image.read(16).unresolvedRelocations,true);
    assert.ok(image.read(64).addedLines > 0);
    image.put(0x728,0);
    assert.equal(image.read(64).unresolvedRelocations,true);
    image.put(0x608,(2n << 32n) | 1024n); // r_sym == symbol count
    assert.deepEqual([16,64].map(offset => image.read(offset).unresolvedRelocations),[true,true]);
  });
}

for (const [name,bounds,str] of [
  ['earlier DT_STRTAB',[],0x6c0], ['gap before DT_STRTAB',[]],
  ['smaller DT_HASH',[...copyHash,39,72]], ['smaller DT_SYMTABSZ',[...copySize,4,0x400690]],
  ['overlapping DT_STRTAB',[39,72],0x6f8],
  ['partial DT_SYMTABSZ',[39,73]], ['unmapped DT_SYMTABSZ',[39,264]],
  ['truncated DT_HASH',[4,0x4007f8]], ['unmapped hash symbol span',[4,0x4006a0]],
]) test('REG-ELF-LOADER-TABLES sectionless COPY rejects ' + name, () => {
  const image = sectionlessCopy(bounds,str);
  image.put(0x690,(3n << 32n) | 1n);
  image.put(0x6a0,(11n << 32n) | 1n);
  image.put(0x7f8,(3n << 32n) | 1n);
  image.put(0x608,(2n << 32n) | 1024n);
  const reads = [16,64].map(offset => image.read(offset));
  assert.deepEqual(reads.map(out => out.unresolvedRelocations),[true,true]);
  assert.deepEqual(reads.map(out => out.addedLines),[0,0]);
});

test('REG-ELF-LOADER-TABLES incomplete and unmodeled relocation metadata cannot authorize snapshots', () => {
  for (const tags of [[7,0x400600,8,25,9,24], [7,0x4007f8,8,24,9,24], [7,0x400600,9,24],
    [...relaTags,7,0x400600], [23,0x400600,2,24,20,42], [36,0x400600,35,24,37,16],
    ...[0x6000000f,0x60000012,0x70000011,0x70000013,0x6fffe000,0x6ffffef8].map(tag => [tag,8])]) {
    const out = loaderTableImage({tags,stripped:true,entries:[0x420100,999,0]}).read();
    assert.equal(out.unresolvedRelocations,true,tags.join(','));
    assert.equal(out.addedLines,0);
  }
  for (const options of [{section:19}, {tags:relrTags,stripped:true}]) {
    assert.equal(loaderTableImage({...options,entries:[3,0x420100,1]}).read().unresolvedRelocations,true);
  }
});

test('REG-ELF-EMIT-RELOCS linked PREL32 is already applied unless selected for runtime relocation', () => {
  // --emit-relocs preserves the link-time displacement S + A - P = 42.
  const options = {section:4,allocated:false,entries:[0x420000,261,0x42002a]};
  const image = loaderTableImage(options);
  assert.ok(image.read().addedLines > 0);
  assert.match(image.read().text,/0x2a, 0x00, 0x00, 0x00/);
  assert.match(image.decompile()?.pseudocode,/0x2a, 0x00, 0x00, 0x00/);
  for (const runtime of [{allocated:true},{tags:relaTags}]) {
    const dynamic = loaderTableImage({...options,...runtime});
    assert.equal(dynamic.read().unresolvedRelocations,true);
    assert.equal(dynamic.decompile(),null);
  }
});

test('REG-ELF-LOADER-TABLES reject invalid PT_DYNAMIC mapping, truncated sections and false RELACOUNT', () => {
  for (const [offset,value] of [[64 + 2*56 + 8,0x500], [64 + 2*56 + 32,0x110],
    [64 + 32,0x610], [64 + 48,3]]) {
    const image = loaderTableImage({tags:relaTags,stripped:true,entries:[0x420100,999,0]});
    image.put(offset,value);
    assert.equal(image.read().unresolvedRelocations,true,offset.toString(16));
  }
  for (const section of [4,19]) {
    const image = loaderTableImage({section,entries:[0x420100,0,0]});
    const d = new DataView(image.buf.buffer);
    image.put(Number(d.getBigUint64(40,true)) + 4*64 + 24,image.buf.length - 4);
    assert.equal(image.read().unresolvedRelocations,true);
  }
  // Loaders can apply the counted relative prefix without checking r_type.
  const counted = loaderTableImage({tags:[...relaTags,0x6ffffff9,1],stripped:true,entries:[0x420000,0,0]});
  assert.equal(counted.read().unresolvedRelocations,true);
});

test('#10321: worker verifies dynamic RELR writes against the current image', async t => {
  const {createEngineClient} = await import('../js/platform/engine-worker-client.js');
  const {decompileOffThread} = await import('../js/platform/decompile-rpc.js');
  const client = createEngineClient({maxWorkers:1});
  t.after(() => client.dispose());
  const instructions = [0x90000108,0xb9400100,0xd65f03c0].map((word,row) =>
    ({word,row,address:0x400300n + BigInt(row*4)}));
  const run = bitmap => {
    const {buf} = loaderTableImage({tags:relrTags, stripped:true, entries:[0x41fff8,bitmap,1]});
    return decompileOffThread({arch:'arm64', instructions}, {
      autoWasm:true, engineOnly:true, fileBytes:buf, addr:0x400300n, name:'read_word',
    }, {client});
  };
  const clear = await run(1);
  assert.equal(clear.engine, 'wasm');
  assert.match(clear.pseudocode,/0x2a, 0x00, 0x00, 0x00/);
  await assert.rejects(run(3), {code:'AUTO_WASM_REQUIRED', domain:'decompile', operation:'wasm_rejected'});
});
