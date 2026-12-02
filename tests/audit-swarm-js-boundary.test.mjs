import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decompile,
  extractArm64Words,
  normalizeStackSlotAliases,
} from '../js/decompile.js';
import {
  EXPLICIT_UNSUPPORTED_ARM64_MNEMONICS,
  initHexEngineWasmAsync,
  postprocessWasmGeneralC,
  wasmDecompileArm64Function,
} from '../js/core/hex-engine-bridge.js';
import {
  DwarfDebugInfoProvider,
  companionDebugSections,
} from '../js/analysis/debug/dwarf.js';
import { parseCompactUnwind } from '../js/binary/macho-core.js';
import { ByteView } from '../js/binary/reader.js';

// ============================================================================
// 1. js/decompile.js
// ============================================================================

test('normalizeStackSlotAliases keeps local_p<HEX> distinct from var_<HEX> and normalizes 64-bit two\'s-complement negative offsets', () => {
  const lines = [
    'int64_t var_10;',
    'int64_t local_p10;',
    'int64_t local_pFFFFFFFFFFFFFFF0;',
    'var_10 = a1;',
    'local_p10 = a2;',
    'return var_10 + local_p10 + local_pFFFFFFFFFFFFFFF0;',
  ];
  const out = normalizeStackSlotAliases(lines);
  const joined = out.join('\n');

  assert.ok(joined.includes('local_p10 = a2;'), 'positive local_p10 must never be merged into var_10');
  assert.ok(joined.includes('int64_t local_p10;'), 'positive local_p10 declaration must remain intact');
  assert.ok(!joined.includes('local_pFFFFFFFFFFFFFFF0'), 'two\'s-complement negative local_pFFFFFFFFFFFFFFF0 must normalize to var_10');
  assert.ok(joined.includes('return var_10 + local_p10 + var_10;'), 'normalized expression must keep local_p10 distinct from var_10');
  assert.equal(out.filter((l) => l.trim() === 'int64_t var_10;').length, 1, 'duplicate var_10 declaration must be elided');
});

test('normalizeStackSlotAliases normalizes standalone 64-bit two\'s-complement negative local_p without colliding with local_p10', () => {
  const lines = [
    'uint64 local_pFFFFFFFFFFFFFFF0;',
    'uint64 local_p10;',
    'local_pFFFFFFFFFFFFFFF0 = 1;',
    'local_p10 = 2;',
    'return local_pFFFFFFFFFFFFFFF0 + local_p10;',
  ];
  const out = normalizeStackSlotAliases(lines);
  assert.deepEqual(out, [
    'uint64 var_10;',
    'uint64 local_p10;',
    'var_10 = 1;',
    'local_p10 = 2;',
    'return var_10 + local_p10;',
  ]);
});

test('normalizeStackSlotAliases still merges negative local_<HEX> (without p) into var_<HEX>', () => {
  const lines = [
    'int64_t var_18;',
    'int64_t local_18;',
    'local_18 = 42;',
    'return var_18 + local_18;',
  ];
  const out = normalizeStackSlotAliases(lines);
  assert.deepEqual(out, [
    'int64_t var_18;',
    'var_18 = 42;',
    'return var_18 + var_18;',
  ]);
});

test('extractArm64Words rejects non-integer/out-of-range words and word/rawBytes mismatches', () => {
  // Fractional word rejected
  assert.equal(extractArm64Words([{ word: 1.5 }]), null);
  // Negative word rejected
  assert.equal(extractArm64Words([{ word: -1 }]), null);
  // Overflowing uint32 rejected
  assert.equal(extractArm64Words([{ word: 0x100000000 }]), null);
  // Fractional word rejected even if valid rawBytes is present
  assert.equal(
    extractArm64Words([{ word: 1.5, rawBytes: new Uint8Array([0xc0, 0x03, 0x5f, 0xd6]) }]),
    null,
  );

  // Matching word and little-endian rawBytes accepted
  const ok = extractArm64Words([
    { address: 0x1000n, word: 0xd65f03c0, rawBytes: new Uint8Array([0xc0, 0x03, 0x5f, 0xd6]) },
  ]);
  assert.ok(ok instanceof Uint32Array);
  assert.equal(ok.length, 1);
  assert.equal(ok[0], 0xd65f03c0);

  // Mismatched word and rawBytes rejected
  const mismatch = extractArm64Words([
    { address: 0x1000n, word: 0xd65f03c0, rawBytes: new Uint8Array([0x1f, 0x20, 0x03, 0xd5]) },
  ]);
  assert.equal(mismatch, null);
});

test('decompile records ILP32 pointer-width context for arm64_32 instead of silently treating it as LP64', async () => {
  await initHexEngineWasmAsync();
  const model = {
    arch: 'arm64_32',
    name: 'ilp32_add',
    instructions: [
      { address: 0x1000n, mn: 'add', ops: 'w0, w0, w1', word: 0x0b010000 },
      { address: 0x1004n, mn: 'ret', ops: '', word: 0xd65f03c0 },
    ],
  };
  const res = decompile(model, { arch: 'arm64_32', addr: 0x1000n, name: 'ilp32_add' });
  assert.equal(res.wasmAccelerated, true);
  assert.equal(res.arch, 'arm64_32');
  assert.equal(res.pointerSizeBytes, 4);
  assert.equal(res.abiModel, 'ilp32');
  assert.ok(res.warnings.includes('arm64_32_ilp32_pointer_width:4'));
});

// ============================================================================
// 2. js/core/hex-engine-bridge.js
// ============================================================================

test('EXPLICIT_UNSUPPORTED_ARM64_MNEMONICS omits mneg and smull and WASM general emitter handles both', async () => {
  assert.equal(EXPLICIT_UNSUPPORTED_ARM64_MNEMONICS.has('mneg'), false);
  assert.equal(EXPLICIT_UNSUPPORTED_ARM64_MNEMONICS.has('smull'), false);

  await initHexEngineWasmAsync();
  const mnegRes = wasmDecompileArm64Function({
    words: new Uint32Array([0x1b01fc00, 0xd65f03c0]), // mneg w0, w0, w1; ret
    baseAddr: 0x2000n,
    funcName: 'fn_mneg',
    insns: [
      { address: 0x2000n, mn: 'mneg', ops: 'w0, w0, w1', word: 0x1b01fc00 },
      { address: 0x2004n, mn: 'ret', ops: '', word: 0xd65f03c0 },
    ],
    allowGeneralObjcWasm: true,
  });
  assert.ok(mnegRes && typeof mnegRes.pseudocode === 'string' && mnegRes.pseudocode.length > 0);

  const smullRes = wasmDecompileArm64Function({
    words: new Uint32Array([0x9b217c00, 0xd65f03c0]), // smull x0, w0, w1; ret
    baseAddr: 0x2100n,
    funcName: 'fn_smull',
    insns: [
      { address: 0x2100n, mn: 'smull', ops: 'x0, w0, w1', word: 0x9b217c00 },
      { address: 0x2104n, mn: 'ret', ops: '', word: 0xd65f03c0 },
    ],
    allowGeneralObjcWasm: true,
  });
  assert.ok(smullRes && typeof smullRes.pseudocode === 'string' && smullRes.pseudocode.length > 0);
});

test('postprocessWasmGeneralC prefers explicit structured metadata over substring sniffing while preserving fallback compatibility', () => {
  // Even with the legacy marker present, explicit isGeneralOutput: false skips general postprocessing.
  const generalLike = [
    '/* arguments unknown */',
    'uint64 sub_1000(uint64 x0)',
    '{',
    '    return x0;',
    '}',
  ].join('\n');

  const forcedSimple = postprocessWasmGeneralC(generalLike, { isGeneralOutput: false });
  assert.equal(forcedSimple.text, generalLike);
  assert.equal(forcedSimple.addedLines, 0);

  const forcedSimpleByKind = postprocessWasmGeneralC(generalLike, { emitterKind: 'simple' });
  assert.equal(forcedSimpleByKind.text, generalLike);

  // Without any legacy marker, explicit emitMeta / emitterKind activates general postprocessing.
  const markerlessGeneral = [
    'uint64 sub_2000(uint64 a1)',
    '{',
    '    uint64 r0 = a1;',
    '    r0 = sub_3000();',
    '    return r0;',
    '}',
  ].join('\n');
  const noopSymbolFor = () => null;

  const withoutFlag = postprocessWasmGeneralC(markerlessGeneral, { symbolFor: noopSymbolFor });
  assert.equal(withoutFlag.text, markerlessGeneral, 'markerless text without explicit flag stays on simple fast path');

  const viaMeta = postprocessWasmGeneralC(markerlessGeneral, {
    symbolFor: noopSymbolFor,
    emitMeta: { isGeneral: true },
  });
  assert.match(viaMeta.text, /#include <stdbool\.h>/, 'explicit emitMeta.isGeneral=true must run general postprocessing');
  assert.ok(viaMeta.addedLines > 0);

  const viaEmitterKind = postprocessWasmGeneralC(markerlessGeneral, {
    symbolFor: noopSymbolFor,
    emitterKind: 'general',
  });
  assert.match(viaEmitterKind.text, /#include <stdbool\.h>/, 'explicit emitterKind="general" must run general postprocessing');

  // Backward compatibility: without explicit flag, legacy marker sniffing still triggers.
  const legacyGeneral = [
    '/* arguments unknown */',
    'uint64 sub_2000(uint64 a1)',
    '{',
    '    uint64 x0 = a1;',
    '    x0 = sub_3000();',
    '    return x0;',
    '}',
  ].join('\n');
  const viaFallback = postprocessWasmGeneralC(legacyGeneral, { symbolFor: noopSymbolFor });
  assert.match(viaFallback.text, /#include <stdbool\.h>/, 'legacy callers without explicit flag keep backward-compatible sniffing');
});

// ============================================================================
// 3. js/analysis/debug/dwarf.js
// ============================================================================

function buildSyntheticMachODsym(dwarfSections) {
  // Minimal 64-bit little-endian Mach-O (MH_DSYM = 0xa) with one LC_SEGMENT_64("__DWARF")
  const headerSize = 32;
  const segCmdSize = 72 + dwarfSections.length * 80;
  const payloadStart = (headerSize + segCmdSize + 15) & ~15;
  let totalPayload = 0;
  for (const s of dwarfSections) totalPayload += s.bytes.length;
  const buf = new Uint8Array(payloadStart + totalPayload);
  const dv = new DataView(buf.buffer);
  const enc = new TextEncoder();

  // mach_header_64
  dv.setUint32(0, 0xfeedfacf, true); // MH_MAGIC_64
  dv.setInt32(4, 0x0100000c, true);  // CPU_TYPE_ARM64
  dv.setInt32(8, 0, true);           // subtype
  dv.setUint32(12, 0xa, true);       // MH_DSYM
  dv.setUint32(16, 1, true);         // ncmds
  dv.setUint32(20, segCmdSize, true);// sizeofcmds
  dv.setUint32(24, 0, true);         // flags
  dv.setUint32(28, 0, true);         // reserved

  // LC_SEGMENT_64 (0x19)
  const cmdOff = headerSize;
  dv.setUint32(cmdOff + 0, 0x19, true);
  dv.setUint32(cmdOff + 4, segCmdSize, true);
  buf.set(enc.encode('__DWARF'), cmdOff + 8);
  dv.setBigUint64(cmdOff + 24, 0x100000000n, true); // vmaddr
  dv.setBigUint64(cmdOff + 32, BigInt(totalPayload || 0x1000), true); // vmsize
  dv.setBigUint64(cmdOff + 40, BigInt(payloadStart), true); // fileoff
  dv.setBigUint64(cmdOff + 48, BigInt(totalPayload), true); // filesize
  dv.setUint32(cmdOff + 56, 1, true); // maxprot
  dv.setUint32(cmdOff + 60, 1, true); // initprot
  dv.setUint32(cmdOff + 64, dwarfSections.length, true); // nsects
  dv.setUint32(cmdOff + 68, 0, true); // flags

  let cursor = payloadStart;
  for (let i = 0; i < dwarfSections.length; i++) {
    const s = dwarfSections[i];
    const secOff = cmdOff + 72 + i * 80;
    buf.set(enc.encode(s.name.slice(0, 16)), secOff + 0);
    buf.set(enc.encode('__DWARF'), secOff + 16);
    dv.setBigUint64(secOff + 32, 0x100000000n + BigInt(cursor - payloadStart), true); // addr
    dv.setBigUint64(secOff + 40, BigInt(s.bytes.length), true); // size
    dv.setUint32(secOff + 48, cursor, true); // offset
    buf.set(s.bytes, cursor);
    cursor += s.bytes.length;
  }
  return buf;
}

test('companionDebugSections extracts __DWARF sections from Mach-O .dSYM companions', () => {
  const dsym = buildSyntheticMachODsym([
    { name: '__debug_info', bytes: new Uint8Array([1, 2, 3, 4]) },
    { name: '__debug_abbrev', bytes: new Uint8Array([5, 6]) },
    { name: '__debug_str', bytes: new Uint8Array([0x66, 0x6f, 0x6f, 0x00]) },
    { name: '__debug_line', bytes: new Uint8Array([7, 8, 9]) },
    { name: '__debug_loclists', bytes: new Uint8Array([10, 11, 12]) },
    { name: '__debug_str_offs', bytes: new Uint8Array([13, 14, 15, 16]) },
  ]);

  const extracted = companionDebugSections(dsym);
  assert.ok(extracted, 'expected Mach-O .dSYM sections to be extracted');
  assert.deepEqual([...extracted['.debug_info']], [1, 2, 3, 4]);
  assert.deepEqual([...extracted['.debug_abbrev']], [5, 6]);
  assert.deepEqual([...extracted['.debug_str']], [0x66, 0x6f, 0x6f, 0x00]);
  assert.deepEqual([...extracted['.debug_line']], [7, 8, 9]);
  assert.deepEqual([...extracted['.debug_loclists']], [10, 11, 12]);
  assert.deepEqual([...extracted['.debug_str_offsets']], [13, 14, 15, 16]);
});

test('DwarfDebugInfoProvider accepts DW_TAG_reference_type, DW_TAG_inheritance, DW_TAG_inlined_subroutine and normalizes __debug_loclists', () => {
  // Build minimal DWARF4 CU containing:
  //   1: DW_TAG_compile_unit (0x11, children=1)
  //   2: DW_TAG_base_type (0x24, children=0): name="int", byte_size=4, encoding=5 (signed)
  //   3: DW_TAG_reference_type (0x10, children=0): type=ref4(base_type)
  //   4: DW_TAG_inheritance (0x1c, children=0): type=ref4(base_type)
  //   5: DW_TAG_inlined_subroutine (0x1d, children=0): name="helper"
  //   6: DW_TAG_variable (0x34, children=0): name="r", type=ref4(reference_type)
  const abbrev = new Uint8Array([
    1, 0x11, 1, 0, 0,                                       // CU
    2, 0x24, 0, 0x03, 0x08, 0x0b, 0x0b, 0x3e, 0x0b, 0, 0,   // base_type(name:string, byte_size:data1, encoding:data1)
    3, 0x10, 0, 0x49, 0x13, 0, 0,                           // reference_type(type:ref4)
    4, 0x1c, 0, 0x49, 0x13, 0, 0,                           // inheritance(type:ref4)
    5, 0x1d, 0, 0x03, 0x08, 0, 0,                           // inlined_subroutine(name:string)
    6, 0x34, 0, 0x03, 0x08, 0x49, 0x13, 0, 0,               // variable(name:string, type:ref4)
    0,
  ]);

  // CU header (DWARF32 v4): unit_length(4), version(2)=4, abbrev_off(4)=0, addr_size(1)=8 => 11 bytes
  // DIE offsets:
  //   11: abbrev 1 (CU) -> 1 byte
  //   12: abbrev 2 (base_type "int\0", 4, 5) -> 1 + 4 + 1 + 1 = 7 bytes
  //   19: abbrev 3 (reference_type -> ref4=12) -> 1 + 4 = 5 bytes
  //   24: abbrev 4 (inheritance -> ref4=12) -> 1 + 4 = 5 bytes
  //   29: abbrev 5 (inlined_subroutine "helper\0") -> 1 + 7 = 8 bytes
  //   37: abbrev 6 (variable "r\0", ref4=19) -> 1 + 2 + 4 = 7 bytes
  //   44: 0 (end children) -> 1 byte
  // Total = 45 bytes => unit_length = 41
  const info = new Uint8Array(45);
  const dv = new DataView(info.buffer);
  dv.setUint32(0, 41, true);
  dv.setUint16(4, 4, true);
  dv.setUint32(6, 0, true);
  info[10] = 8;

  info[11] = 1; // CU
  info[12] = 2; // base_type
  info.set([0x69, 0x6e, 0x74, 0x00, 4, 5], 13);
  info[19] = 3; // reference_type
  dv.setUint32(20, 12, true);
  info[24] = 4; // inheritance
  dv.setUint32(25, 12, true);
  info[29] = 5; // inlined_subroutine
  info.set([0x68, 0x65, 0x6c, 0x70, 0x65, 0x72, 0x00], 30);
  info[37] = 6; // variable "r"
  info.set([0x72, 0x00], 38);
  dv.setUint32(40, 19, true);
  info[44] = 0;

  const provider = new DwarfDebugInfoProvider();
  const result = provider.probe({
    endian: 'little',
    debugSections: {
      __debug_info: info,
      __debug_abbrev: abbrev,
      __debug_loclists: new Uint8Array([0, 0, 0, 0]),
    },
  });

  assert.equal(result.diagnostics.length, 0, `unexpected diagnostics: ${result.diagnostics.join('; ')}`);
  assert.ok(result.sections.includes('debug_loclists'), 'debug_loclists must be preserved in normalized sections');

  const typePage = provider.types(result);
  assert.equal(typePage.records.length, 1);
  assert.equal(typePage.records[0].name, 'r');
  assert.equal(typePage.records[0].descriptor.claim.name, 'int &');
  assert.equal(typePage.records[0].descriptor.complete, true);
});

// ============================================================================
// 4. js/binary/macho-core.js
// ============================================================================

test('parseCompactUnwind wires parsed lsdaOff entries into unwindEntries and compactUnwind metadata', () => {
  // Layout of __unwind_info (v1):
  //   0..27:  header (28 bytes)
  //   28..51: first-level index (2 entries * 12 bytes = 24 bytes; entry 0 + sentinel)
  //   52..67: LSDA index array (2 pairs * 8 bytes = 16 bytes)
  //   68..91: regular second-level page (kind=2, 8-byte header + 2 * 8-byte entries = 24 bytes)
  const buf = new Uint8Array(92);
  const dv = new DataView(buf.buffer);

  // Header
  dv.setUint32(0, 1, true);   // version = 1
  dv.setUint32(4, 28, true);  // commonEncodingsArraySectionOffset
  dv.setUint32(8, 0, true);   // commonEncodingsArrayCount
  dv.setUint32(12, 28, true); // personalityArraySectionOffset
  dv.setUint32(16, 0, true);  // personalityArrayCount
  dv.setUint32(20, 28, true); // indexSectionOffset
  dv.setUint32(24, 2, true);  // indexCount (1 page + 1 sentinel)

  // First-level index[0]
  dv.setUint32(28, 0x1000, true); // functionOffset
  dv.setUint32(32, 68, true);     // secondLevelPagesSectionOffset
  dv.setUint32(36, 52, true);     // lsdaIndexArraySectionOffset

  // First-level index[1] (sentinel)
  dv.setUint32(40, 0x1200, true); // end functionOffset
  dv.setUint32(44, 0, true);      // sentinel pageOff = 0
  dv.setUint32(48, 68, true);     // lsdaIndexArray end offset (52..68 => 2 pairs)

  // LSDA index entries (52..67)
  dv.setUint32(52, 0x1000, true); // fn0 offset
  dv.setUint32(56, 0x5000, true); // fn0 LSDA offset
  dv.setUint32(60, 0x1100, true); // fn1 offset
  dv.setUint32(64, 0x5040, true); // fn1 LSDA offset

  // Regular second-level page at offset 68
  dv.setUint32(68, 2, true);      // UNWIND_SECOND_LEVEL_REGULAR
  dv.setUint16(72, 8, true);      // entryPageOffset
  dv.setUint16(74, 2, true);      // entryCount
  dv.setUint32(76, 0x1000, true); // fn0 start
  dv.setUint32(80, 0x02000000, true); // encoding
  dv.setUint32(84, 0x1100, true); // fn1 start
  dv.setUint32(88, 0x02000000, true); // encoding

  const base = 0x100000000n;
  const seg = { name: '__TEXT', address: base, size: 0x10000n, fileSize: 0x10000n, perms: { execute: true } };
  const image = {
    bytes: buf,
    arch: 'arm64',
    sections: [{ name: '__unwind_info', fileOffset: 0n, fileSize: BigInt(buf.length) }],
    segments: [seg],
    unwindEntries: [],
    functions: [],
    metadata: {},
    warnings: [],
    segmentAt(a) { return a >= base && a < base + seg.size ? seg : null; },
  };

  parseCompactUnwind(new ByteView(buf), image);

  assert.equal(image.metadata.compactUnwind.complete, true);
  assert.equal(image.metadata.compactUnwind.lsdaCount, 2);
  assert.equal(image.unwindLsdaEntries.length, 2);
  assert.equal(image.metadata.compactUnwind.lsdaByFunction.get(base + 0x1000n), base + 0x5000n);
  assert.equal(image.metadata.compactUnwind.lsdaByFunction.get(base + 0x1100n), base + 0x5040n);
  assert.equal(image.unwindEntries.length, 2);
  assert.equal(image.unwindEntries[0].lsda, base + 0x5000n);
  assert.equal(image.unwindEntries[1].lsda, base + 0x5040n);
});
