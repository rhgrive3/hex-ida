import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { parseSourceRanges } from '../js/binary/source-reader.js';
import { asByteSource } from '../js/binary/source.js';
import { parseMachO } from '../js/binary/macho.js';
import { parsePE } from '../js/binary/pe.js';
import { parseChainedImports } from '../js/binary/macho-dyld.js';
import { ByteView } from '../js/binary/reader.js';
import { buildWasmAnalysisInputs, MAX_SECTION_BYTES } from '../js/analysis/wasm-input-builder.js';
import { resetAllTelemetry, getFallbackCount } from '../js/core/wasm-telemetry.js';

function buildMinimalMachOWithFarSymtab({ fileSize = 0x10000, symoff = 0x8000, nsyms = 4, stroff = 0x8100, strsize = 64 } = {}) {
  const buf = new Uint8Array(fileSize);
  const dv = new DataView(buf.buffer);
  const te = new TextEncoder();

  // mach_header_64 (32 bytes)
  dv.setUint32(0, 0xfeedfacf, true); // MH_MAGIC_64
  dv.setInt32(4, 0x0100000c, true);  // CPU_TYPE_ARM64
  dv.setInt32(8, 0, true);
  dv.setUint32(12, 2, true);         // MH_EXECUTE
  dv.setUint32(16, 2, true);         // ncmds: LC_SEGMENT_64 + LC_SYMTAB
  dv.setUint32(20, 152 + 24, true);  // sizeofcmds
  dv.setUint32(24, 0, true);
  dv.setUint32(28, 0, true);

  // LC_SEGMENT_64 (72 + 80 = 152 bytes)
  const seg = 32;
  dv.setUint32(seg, 0x19, true);
  dv.setUint32(seg + 4, 152, true);
  te.encodeInto('__TEXT', buf.subarray(seg + 8, seg + 24));
  dv.setBigUint64(seg + 24, 0x100000000n, true);
  dv.setBigUint64(seg + 32, BigInt(fileSize), true);
  dv.setBigUint64(seg + 40, 0n, true);
  dv.setBigUint64(seg + 48, BigInt(fileSize), true);
  dv.setUint32(seg + 56, 5, true); // maxprot R|X
  dv.setUint32(seg + 60, 5, true); // initprot R|X
  dv.setUint32(seg + 64, 1, true); // nsects

  const sec = seg + 72;
  te.encodeInto('__text', buf.subarray(sec, sec + 16));
  te.encodeInto('__TEXT', buf.subarray(sec + 16, sec + 32));
  dv.setBigUint64(sec + 32, 0x100001000n, true);
  dv.setBigUint64(sec + 40, 0x100n, true);
  dv.setUint32(sec + 48, 0x1000, true);
  dv.setUint32(sec + 52, 2, true);
  dv.setUint32(sec + 64, 0x80000400, true); // S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS

  // LC_SYMTAB (24 bytes) pointing far past cache budget
  const st = seg + 152;
  dv.setUint32(st, 0x2, true);
  dv.setUint32(st + 4, 24, true);
  dv.setUint32(st + 8, symoff, true);
  dv.setUint32(st + 12, nsyms, true);
  dv.setUint32(st + 16, stroff, true);
  dv.setUint32(st + 20, strsize, true);

  // Symbol table at symoff (16 bytes per nlist_64)
  if (symoff + nsyms * 16 <= fileSize && stroff + strsize <= fileSize) {
    te.encodeInto('\0_main\0', buf.subarray(stroff, stroff + 7));
    dv.setUint32(symoff, 1, true);        // n_strx -> "_main"
    dv.setUint8(symoff + 4, 0x0f);        // N_EXT | N_SECT
    dv.setUint8(symoff + 5, 1);           // section 1
    dv.setBigUint64(symoff + 8, 0x100001000n, true);
  }
  return buf;
}

function buildMinimalPEWithFarCoffSymtab({ fileSize = 0x10000, ptrSymbols = 0x8000, numberOfSymbols = 1 } = {}) {
  const buf = new Uint8Array(fileSize);
  const dv = new DataView(buf.buffer);
  const te = new TextEncoder();

  // DOS header
  dv.setUint16(0, 0x5a4d, true); // MZ
  dv.setUint32(0x3c, 0x80, true);

  // PE signature + COFF header at 0x80
  const pe = 0x80;
  dv.setUint32(pe, 0x00004550, true); // PE\0\0
  const coff = pe + 4;
  dv.setUint16(coff, 0x8664, true);          // AMD64
  dv.setUint16(coff + 2, 1, true);           // numberOfSections
  dv.setUint32(coff + 8, ptrSymbols, true);  // PointerToSymbolTable
  dv.setUint32(coff + 12, numberOfSymbols, true);
  dv.setUint16(coff + 16, 0xf0, true);       // SizeOfOptionalHeader (PE32+ with 16 dirs)
  dv.setUint16(coff + 18, 0x0022, true);

  // Optional header PE32+ at coff + 20 (0x98)
  const opt = coff + 20;
  dv.setUint16(opt, 0x020b, true);           // PE32+
  dv.setUint32(opt + 16, 0x1000, true);      // AddressOfEntryPoint
  dv.setBigUint64(opt + 24, 0x140000000n, true); // ImageBase
  dv.setUint32(opt + 32, 0x1000, true);      // SectionAlignment
  dv.setUint32(opt + 36, 0x200, true);       // FileAlignment
  dv.setUint32(opt + 56, 0x2000, true);      // SizeOfImage
  dv.setUint32(opt + 60, 0x200, true);       // SizeOfHeaders
  dv.setUint16(opt + 68, 3, true);           // Subsystem: CUI
  dv.setUint32(opt + 108, 16, true);         // NumberOfRvaAndSizes

  // Section header at opt + 0xf0 (0x188)
  const sec = opt + 0xf0;
  te.encodeInto('.text', buf.subarray(sec, sec + 8));
  dv.setUint32(sec + 8, 0x100, true);        // VirtualSize
  dv.setUint32(sec + 12, 0x1000, true);      // VirtualAddress
  dv.setUint32(sec + 16, 0x200, true);       // SizeOfRawData
  dv.setUint32(sec + 20, 0x200, true);       // PointerToRawData
  dv.setUint32(sec + 36, 0x60000020, true);  // CODE | EXEC | READ

  // COFF symbol table at ptrSymbols
  if (ptrSymbols + numberOfSymbols * 18 + 4 <= fileSize) {
    te.encodeInto('main', buf.subarray(ptrSymbols, ptrSymbols + 8));
    dv.setUint32(ptrSymbols + 8, 0, true);
    dv.setInt16(ptrSymbols + 12, 1, true);
    dv.setUint32(ptrSymbols + numberOfSymbols * 18, 4, true); // string table size
  }
  return buf;
}

function buildChainedFixupsFixture({ symbolsFormat = 0, symbolPoolBytes = new TextEncoder().encode('_target\0') } = {}) {
  const headerSize = 28;
  const startsOffset = 28;
  const startsSize = 36;
  const importsOffset = startsOffset + startsSize;
  const importsSize = 4; // 1 import, format 1
  const symbolsOffset = importsOffset + importsSize;
  const totalPayload = symbolsOffset + symbolPoolBytes.length;

  const bytes = new Uint8Array(totalPayload);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0, true);              // version
  dv.setUint32(4, startsOffset, true);
  dv.setUint32(8, importsOffset, true);
  dv.setUint32(12, symbolsOffset, true);
  dv.setUint32(16, 1, true);             // importsCount
  dv.setUint32(20, 1, true);             // importsFormat = DYLD_CHAINED_IMPORT
  dv.setUint32(24, symbolsFormat, true); // symbolsFormat

  // lib_ordinal=1, weak=0, name_offset=0
  dv.setUint32(importsOffset, 1, true);
  bytes.set(symbolPoolBytes, symbolsOffset);

  const image = {
    libraries: [{ name: '/usr/lib/libSystem.B.dylib' }],
    imports: [],
    warnings: [],
    metadata: {},
  };
  return { r: new ByteView(bytes, { littleEndian: true }), dc: { offset: 0, size: bytes.length }, image };
}

test('T05-1a: Mach-O optional table degrades to partial when cacheBudgetExhausted', async () => {
  const bytes = buildMinimalMachOWithFarSymtab();
  const source = asByteSource(bytes);
  const image = await parseSourceRanges(source, parseMachO, {}, {
    pageSize: 256,
    maxPageSize: 256,
    maxCachedBytes: 512,
  });
  assert.equal(image.metadata.sourceReads.cacheBudgetExhausted, true);
  assert.equal(image.metadata.machoMetadata.complete, false);
  assert.ok(
    image.metadata.machoMetadata.reasons.some((r) => r.includes('source-cache-budget')),
    `expected source-cache-budget reason, got ${JSON.stringify(image.metadata.machoMetadata.reasons)}`,
  );
});

test('T05-1b: Mach-O mandatory header/load-command truncation still throws under cacheBudgetExhausted', () => {
  const bytes = buildMinimalMachOWithFarSymtab();
  const truncated = bytes.subarray(0, 64); // cuts through LC_SEGMENT_64
  assert.throws(() => parseMachO(truncated, { cacheBudgetExhausted: true }));
});

test('T05-1c: PE optional table degrades to partial when cacheBudgetExhausted', async () => {
  const bytes = buildMinimalPEWithFarCoffSymtab();
  const source = asByteSource(bytes);
  const image = await parseSourceRanges(source, parsePE, {}, {
    pageSize: 256,
    maxPageSize: 256,
    maxCachedBytes: 768,
  });
  assert.equal(image.metadata.sourceReads.cacheBudgetExhausted, true);
  assert.equal(image.metadata.peMetadata.complete, false);
  assert.ok(
    image.metadata.peMetadata.reasons.some((r) => r.includes('source-cache-budget')),
    `expected source-cache-budget reason, got ${JSON.stringify(image.metadata.peMetadata.reasons)}`,
  );
});

test('T05-1d: PE mandatory section table truncation still throws under cacheBudgetExhausted', () => {
  const bytes = buildMinimalPEWithFarCoffSymtab();
  const truncated = bytes.subarray(0, 0x188 + 16); // cuts through section table
  assert.throws(() => parsePE(truncated, { cacheBudgetExhausted: true }));
});

test('T05-2a: Mach-O symbolsFormat=1 decompresses valid zlib symbol pool', () => {
  const compressed = deflateSync(Buffer.from('_target\0'));
  const { r, dc, image } = buildChainedFixupsFixture({ symbolsFormat: 1, symbolPoolBytes: new Uint8Array(compressed) });
  const parsed = parseChainedImports(r, dc, image);
  assert.equal(image.metadata.chainedFixups.complete, true);
  assert.equal(image.metadata.chainedFixups.symbolsComplete, true);
  assert.equal(image.metadata.chainedFixups.importsComplete, true);
  assert.equal(parsed?.length, 1);
  assert.equal(parsed[0].name, '_target');
  assert.equal(image.imports[0].name, '_target');
});

test('T05-2b: Mach-O symbolsFormat=1 rejects malformed non-zlib bytes safely', () => {
  const { r, dc, image } = buildChainedFixupsFixture({
    symbolsFormat: 1,
    symbolPoolBytes: new TextEncoder().encode('_target\0'),
  });
  const parsed = parseChainedImports(r, dc, image);
  assert.equal(parsed, null);
  assert.equal(image.metadata.chainedFixups.complete, false);
  assert.equal(image.metadata.chainedFixups.symbolsComplete, false);
  assert.equal(image.metadata.chainedFixups.importsComplete, false);
  assert.equal(image.metadata.chainedFixups.partialReason, 'compressed-symbol-pool');
});

test('T05-2c: Mach-O symbolsFormat=1 blocks zip-bomb expansion within strict upper bounds', () => {
  // 18 MiB of zeros compresses down to ~18 KiB with zlib
  const bomb = deflateSync(Buffer.alloc(18 * 1024 * 1024, 0));
  assert.ok(bomb.byteLength < 64 * 1024, 'fixture should be highly compressed');
  const { r, dc, image } = buildChainedFixupsFixture({
    symbolsFormat: 1,
    symbolPoolBytes: new Uint8Array(bomb),
  });
  const parsed = parseChainedImports(r, dc, image);
  assert.equal(parsed, null);
  assert.equal(image.metadata.chainedFixups.complete, false);
  assert.equal(image.metadata.chainedFixups.symbolsComplete, false);
  assert.equal(image.metadata.chainedFixups.importsComplete, false);
  assert.equal(image.metadata.chainedFixups.partialReason, 'compressed-symbol-pool');
  assert.ok(image.warnings.some((w) => /limit|bound|budget|exceed/i.test(w)));
});

test('T05-2d: Mach-O unknown symbolsFormat=2 remains unsupported', () => {
  const { r, dc, image } = buildChainedFixupsFixture({ symbolsFormat: 2 });
  const parsed = parseChainedImports(r, dc, image);
  assert.equal(parsed, null);
  assert.equal(image.metadata.chainedFixups.complete, false);
  assert.equal(image.metadata.chainedFixups.partialReason, 'unknown-symbol-pool-format');
});

test('T05-2e: Mach-O symbolsFormat=1 rejects 6-byte truncated zlib prefix as partial', () => {
  const compressed = deflateSync(Buffer.from('_target\0'));
  const truncated6 = new Uint8Array(compressed.subarray(0, 6));
  const { r, dc, image } = buildChainedFixupsFixture({
    symbolsFormat: 1,
    symbolPoolBytes: truncated6,
  });
  const parsed = parseChainedImports(r, dc, image);
  assert.equal(parsed, null);
  assert.equal(image.metadata.chainedFixups.complete, false);
  assert.equal(image.metadata.chainedFixups.symbolsComplete, false);
  assert.equal(image.metadata.chainedFixups.importsComplete, false);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, false);
  assert.equal(image.metadata.chainedFixups.partialReason, 'compressed-symbol-pool');
});

test('T05-2f: Mach-O symbolsFormat=1 guards compressedEnd > r.length safely as partial', () => {
  const compressed = deflateSync(Buffer.from('_target\0'));
  const { r, dc, image } = buildChainedFixupsFixture({
    symbolsFormat: 1,
    symbolPoolBytes: new Uint8Array(compressed),
  });
  const corruptDc = { ...dc, size: dc.size + 1024 };
  const parsed = parseChainedImports(r, corruptDc, image);
  assert.equal(parsed, null);
  assert.equal(image.metadata.chainedFixups.complete, false);
  assert.equal(image.metadata.chainedFixups.symbolsComplete, false);
  assert.equal(image.metadata.chainedFixups.importsComplete, false);
  assert.equal(image.metadata.chainedFixups.bindingSitesComplete, false);
  assert.equal(image.metadata.chainedFixups.partialReason, 'invalid-or-truncated-payload');
});

test('T05-3a: wasm-input-builder propagates and records dataSectionsTruncated on large slice (rttiOnly=false)', async () => {
  resetAllTelemetry();
  const sectionSize = MAX_SECTION_BYTES + 4096;
  const fakeFileSize = 40 * 1024 * 1024;
  const fakeFile = {
    size: fakeFileSize,
    slice(start, end) {
      const len = Math.max(0, Math.min(end, this.size) - start);
      return { async arrayBuffer() { return new ArrayBuffer(len); } };
    },
  };
  const fakeApp = {
    backend: { file: fakeFile },
    store: {
      get(k) {
        if (k === 'regions') {
          return [{
            id: 'd0',
            segment: '__DATA_CONST',
            section: '__const',
            vmAddr: 0x100008000n,
            size: BigInt(sectionSize),
            fileOffset: 0x8000,
          }];
        }
        if (k === 'architecture') return 'arm64';
        return null;
      },
    },
    currentSlice() { return { size: fakeFileSize, offset: 0, info: { textVM: 0x100000000n } }; },
  };
  const out = await buildWasmAnalysisInputs(fakeApp, { rttiOnly: false });
  assert.equal(out.dataSectionsTruncated, true);
  assert.ok(getFallbackCount('wasm_input_builder:data-sections-truncated') >= 1);
});

test('T05-3b: wasm-input-builder propagates and records dataSectionsTruncated on whole-slice path (<=32 MiB)', async () => {
  resetAllTelemetry();
  const sectionSize = MAX_SECTION_BYTES + 4096;
  const fakeFileSize = 20 * 1024 * 1024;
  const fakeFile = {
    size: fakeFileSize,
    slice(start, end) {
      const len = Math.max(0, Math.min(end, this.size) - start);
      return { async arrayBuffer() { return new ArrayBuffer(len); } };
    },
  };
  const fakeApp = {
    backend: { file: fakeFile },
    store: {
      get(k) {
        if (k === 'regions') {
          return [{
            id: 'd0',
            segment: '__DATA_CONST',
            section: '__const',
            vmAddr: 0x100008000n,
            size: BigInt(sectionSize),
            fileOffset: 0x1000,
          }];
        }
        if (k === 'architecture') return 'arm64';
        return null;
      },
    },
    currentSlice() { return { size: fakeFileSize, offset: 0, info: { textVM: 0x100000000n } }; },
  };
  const out = await buildWasmAnalysisInputs(fakeApp, { rttiOnly: false });
  assert.equal(out.dataSectionsTruncated, true);
  assert.ok(getFallbackCount('wasm_input_builder:data-sections-truncated') >= 1);
});

test('T05-3c: wasm-input-builder returns dataSectionsTruncated=false when no truncation occurs', async () => {
  resetAllTelemetry();
  const fakeFileSize = 0x4000;
  const fakeFile = {
    size: fakeFileSize,
    slice(start, end) {
      const len = Math.max(0, Math.min(end, this.size) - start);
      return { async arrayBuffer() { return new ArrayBuffer(len); } };
    },
  };
  const fakeApp = {
    backend: { file: fakeFile },
    store: {
      get(k) {
        if (k === 'regions') {
          return [{
            id: 'd0',
            segment: '__DATA_CONST',
            section: '__const',
            vmAddr: 0x100001000n,
            size: 0x100n,
            fileOffset: 0x1000,
          }];
        }
        if (k === 'architecture') return 'arm64';
        return null;
      },
    },
    currentSlice() { return { size: fakeFileSize, offset: 0, info: { textVM: 0x100000000n } }; },
  };
  const out = await buildWasmAnalysisInputs(fakeApp, { rttiOnly: false });
  assert.equal(out.dataSectionsTruncated, false);
  assert.equal(getFallbackCount('wasm_input_builder:data-sections-truncated'), 0);
});
