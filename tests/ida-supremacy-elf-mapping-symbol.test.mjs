import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parseELF } from '../js/binary/elf.js';
import { isElfMappingSymbol, suppressElfMappingSymbolFunctionNames } from '../js/binary/elf-aarch64-mapping.js';
import { BinaryImage, functionSeed } from '../js/binary/model.js';
import { analysisFromBinaryImage } from '../js/platform/analysis-result.js';
import { SymbolIndex } from '../js/symbols.js';

const MAPPING_SYM_RE = /^\$[xadtn](?:\.|$)/;

function makeSyntheticAarch64Elf({ entry = 0x1100n, symbols = [], codeWords = [0xd65f03c0, 0xd503201f, 0xd65f03c0, 0xd65f03c0] } = {}) {
  const enc = new TextEncoder();
  const shstr = enc.encode('\0.text\0.symtab\0.strtab\0.shstrtab\0');
  const strParts = [new Uint8Array([0])];
  const nameOffs = [];
  let cur = 1;
  for (const sym of symbols) {
    nameOffs.push(cur);
    const b = enc.encode(`${sym.name}\0`);
    strParts.push(b);
    cur += b.length;
  }
  const strtab = new Uint8Array(cur);
  let pos = 0;
  for (const part of strParts) { strtab.set(part, pos); pos += part.length; }

  const textBytes = new Uint8Array(codeWords.length * 4);
  const textView = new DataView(textBytes.buffer);
  for (let i = 0; i < codeWords.length; i++) textView.setUint32(i * 4, codeWords[i], true);

  const symCount = 1 + symbols.length;
  const symtab = new Uint8Array(symCount * 24);
  const symView = new DataView(symtab.buffer);
  for (let i = 0; i < symbols.length; i++) {
    const s = symbols[i];
    const off = (i + 1) * 24;
    symView.setUint32(off + 0, nameOffs[i], true);
    symView.setUint8(off + 4, s.info ?? 0x00);
    symView.setUint8(off + 5, 0);
    symView.setUint16(off + 6, s.shndx ?? 1, true);
    symView.setBigUint64(off + 8, s.value ?? 0x1100n, true);
    symView.setBigUint64(off + 16, s.size ?? 0n, true);
  }

  const ehdrSize = 64;
  const phdrSize = 56;
  const textOff = 0x100;
  const textAddr = 0x1100n;
  const symOff = textOff + textBytes.length;
  const strOff = symOff + symtab.length;
  const shstrOff = strOff + strtab.length;
  const shOff = (shstrOff + shstr.length + 7) & ~7;
  const totalSize = shOff + 5 * 64;

  const bytes = new Uint8Array(totalSize);
  const v = new DataView(bytes.buffer);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  v.setUint16(16, 2, true);       // ET_EXEC
  v.setUint16(18, 183, true);     // EM_AARCH64
  v.setUint32(20, 1, true);       // EV_CURRENT
  v.setBigUint64(24, entry, true);
  v.setBigUint64(32, BigInt(ehdrSize), true);
  v.setBigUint64(40, BigInt(shOff), true);
  v.setUint16(52, ehdrSize, true);
  v.setUint16(54, phdrSize, true);
  v.setUint16(56, 1, true);
  v.setUint16(58, 64, true);
  v.setUint16(60, 5, true);
  v.setUint16(62, 4, true);

  // PT_LOAD covering .text (p_offset % p_align === p_vaddr % p_align)
  v.setUint32(ehdrSize + 0, 1, true);
  v.setUint32(ehdrSize + 4, 5, true); // PF_R | PF_X
  v.setBigUint64(ehdrSize + 8, BigInt(textOff), true);
  v.setBigUint64(ehdrSize + 16, textAddr, true);
  v.setBigUint64(ehdrSize + 24, textAddr, true);
  v.setBigUint64(ehdrSize + 32, BigInt(textBytes.length), true);
  v.setBigUint64(ehdrSize + 40, BigInt(textBytes.length), true);
  v.setBigUint64(ehdrSize + 48, 0x1000n, true);

  bytes.set(textBytes, textOff);
  bytes.set(symtab, symOff);
  bytes.set(strtab, strOff);
  bytes.set(shstr, shstrOff);

  const sections = [
    { name: 0, type: 0, flags: 0n, addr: 0n, off: 0, size: 0, link: 0, info: 0, align: 0n, entsize: 0n },
    { name: 1, type: 1, flags: 6n, addr: textAddr, off: textOff, size: textBytes.length, link: 0, info: 0, align: 4n, entsize: 0n },
    { name: 7, type: 2, flags: 0n, addr: 0n, off: symOff, size: symtab.length, link: 3, info: symCount, align: 8n, entsize: 24n },
    { name: 15, type: 3, flags: 0n, addr: 0n, off: strOff, size: strtab.length, link: 0, info: 0, align: 1n, entsize: 0n },
    { name: 23, type: 3, flags: 0n, addr: 0n, off: shstrOff, size: shstr.length, link: 0, info: 0, align: 1n, entsize: 0n },
  ];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const p = shOff + i * 64;
    v.setUint32(p + 0, s.name, true);
    v.setUint32(p + 4, s.type, true);
    v.setBigUint64(p + 8, s.flags, true);
    v.setBigUint64(p + 16, s.addr, true);
    v.setBigUint64(p + 24, BigInt(s.off), true);
    v.setBigUint64(p + 32, BigInt(s.size), true);
    v.setUint32(p + 40, s.link, true);
    v.setUint32(p + 44, s.info, true);
    v.setBigUint64(p + 48, s.align, true);
    v.setBigUint64(p + 56, s.entsize, true);
  }
  return bytes;
}

test('ELF mapping symbols ($x, $d, $a, $t, $x.*, $d.*) are suppressed from naming unnamed functions while preserving mapping metadata', () => {
  const bytes = makeSyntheticAarch64Elf({
    entry: 0x1100n,
    symbols: [
      { name: '$x', info: 0x00, value: 0x1100n, size: 0n },
      { name: '$d.1', info: 0x00, value: 0x1104n, size: 0n },
      { name: '$x.2', info: 0x00, value: 0x1108n, size: 0n },
    ],
  });
  const image = parseELF(bytes);
  // Mapping metadata and $d data-in-code span remain intact.
  assert.equal(image.metadata?.aarch64MappingSymbols?.evidence, 'mapping-symbol');
  assert.deepEqual(
    image.metadata.aarch64MappingSymbols.mappings.map((m) => [m.name, m.kind, m.address]),
    [['$x', 'instruction', 0x1100n], ['$d.1', 'data', 0x1104n], ['$x.2', 'instruction', 0x1108n]],
  );
  assert.equal(image.dataInCode.length, 1);
  assert.equal(image.dataInCode[0].address, 0x1104n);
  assert.equal(image.dataInCode[0].length, 4);

  const analysis = analysisFromBinaryImage(image);
  const index = new SymbolIndex(analysis);
  assert.equal(index.isFunctionStart(0x1100n), true);
  assert.equal(index.nameAt(0x1100n), null, 'mapping symbol $x must not name unnamed entrypoint function');
  assert.equal(index.label(0x1100n), null, 'unnamed function has no symbol label so callers use sub_<addr> fallback');
});

test('suppressElfMappingSymbolFunctionNames handles $x, $d, $a, $t, $x.*, $d.* on PLT/unnamed stubs and preserves real PLT/import names', () => {
  const image = new BinaryImage(new Uint8Array(64), { format: 'elf', arch: 'arm64', bits: 64 });
  image.functions.push(
    functionSeed(0x880n, { size: 32n, source: 'elf-plt-structure', kind: 'stub', exactFunctionStart: true }),
    functionSeed(0x8a0n, { size: 16n, source: 'elf-plt-structure', kind: 'stub', exactFunctionStart: true }),
    functionSeed(0x900n, { size: 16n, source: 'eh-frame', exactFunctionStart: true }),
    functionSeed(0x920n, { size: 16n, source: 'eh-frame', exactFunctionStart: true }),
    functionSeed(0x940n, { size: 16n, source: 'eh-frame', exactFunctionStart: true }),
    functionSeed(0x960n, { size: 16n, source: 'eh-frame', exactFunctionStart: true }),
    functionSeed(0x980n, { size: 16n, source: 'symbol', exactFunctionStart: true }),
  );
  image.symbols.push(
    { name: '$x', address: 0x880n, size: 0n, kind: 'type-0', binding: 'local', defined: true, source: 'symtab' },
    { name: '$x.0', address: 0x8a0n, size: 0n, kind: 'type-0', binding: 'local', defined: true, source: 'symtab' },
    { name: 'printf', address: 0x8a0n, size: 16n, kind: 'stub', binding: 'global', defined: true, source: 'elf-plt-structure' },
    { name: '$d.3', address: 0x900n, size: 0n, kind: 'type-0', binding: 'local', defined: true, source: 'symtab' },
    { name: '$a', address: 0x920n, size: 0n, kind: 'type-0', binding: 'local', defined: true, source: 'symtab' },
    { name: '$t.1', address: 0x940n, size: 0n, kind: 'type-0', binding: 'local', defined: true, source: 'symtab' },
    { name: '$x', address: 0x960n, size: 0n, kind: 'type-0', binding: 'local', defined: true, source: 'symtab' },
    { name: 'asm_helper', address: 0x960n, size: 0n, kind: 'type-0', binding: 'local', defined: true, source: 'symtab' },
    // Non-mapping user function literally named $d (global STT_FUNC, non-zero size) must be preserved.
    { name: '$d', address: 0x980n, size: 16n, kind: 'function', binding: 'global', defined: true, source: 'symtab' },
  );

  assert.equal(isElfMappingSymbol(image.symbols[0]), true);
  assert.equal(isElfMappingSymbol(image.symbols[image.symbols.length - 1]), false);

  suppressElfMappingSymbolFunctionNames(image);
  const index = new SymbolIndex(analysisFromBinaryImage(image));
  assert.equal(index.nameAt(0x880n), null);
  assert.equal(index.label(0x880n), null);
  assert.equal(index.nameAt(0x8a0n), 'printf', 'real PLT stub name must be preserved');
  assert.equal(index.nameAt(0x900n), null);
  assert.equal(index.nameAt(0x920n), null);
  assert.equal(index.nameAt(0x940n), null);
  assert.equal(index.nameAt(0x960n), 'asm_helper', 'local untyped label must win over $x');
  assert.equal(index.nameAt(0x980n), '$d', 'global STT_FUNC named $d is not a mapping symbol');
});

test('reproducing codefuse-arm64 ELF binary emits zero mapping-symbol function names while preserving PLT thunks and mapping metadata', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const binPath = path.join(repoRoot, 'benchmarks/public/codefuse-arm64/inputs/9600e39427753dcf4d4dc4c3ab218eca92bbf2fe898a8d3ca8204202ac0135ce.bin');
  if (!fs.existsSync(binPath)) return;

  const image = parseELF(fs.readFileSync(binPath));
  assert.equal(image.metadata?.aarch64MappingSymbols?.evidence, 'mapping-symbol');
  assert.ok(image.metadata.aarch64MappingSymbols.mappings.length > 0);

  const analysis = analysisFromBinaryImage(image);
  const index = new SymbolIndex(analysis);
  const mappingNamedFuncs = [];
  for (const addr of analysis.funcs) {
    const name = index.nameAt(addr);
    if (name && MAPPING_SYM_RE.test(name)) mappingNamedFuncs.push({ addr, name });
  }
  assert.deepEqual(mappingNamedFuncs, [], 'no function in the ELF binary may be named after a mapping symbol');
  assert.equal(index.isFunctionStart(0x880n), true, 'PLT0 resolver at 0x880 remains indexed as a function start');
  assert.equal(index.nameAt(0x880n), null, 'PLT0 resolver at 0x880 must not be named $x');
  // Real PLT thunk names remain intact.
  const pltSymbols = image.symbols.filter((s) => s.source === 'elf-plt-structure');
  assert.ok(pltSymbols.some((s) => s.name === 'printf'), 'PLT thunk printf must stay named');
});
