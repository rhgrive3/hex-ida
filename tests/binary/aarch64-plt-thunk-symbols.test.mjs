import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseELF } from '../../js/binary/elf.js';
import { analysisFromBinaryImage } from '../../js/platform/analysis-result.js';
import { SymbolIndex } from '../../js/symbols.js';
import { buildSemanticModel } from '../../js/blocks.js';
import { decompile } from '../../js/decompile.js';
import { wasmDecompileArm64Function, resetHexEngineForTest, registerDecompileTarget } from '../../js/core/hex-engine-bridge.js';
import { parseSourceRanges } from '../../js/binary/source-reader.js';
import { BlobByteSource } from '../../js/binary/source.js';

const BASE = 0x400000n;
const EM_AARCH64 = 183;
const PT_LOAD = 1;
const PT_DYNAMIC = 2;
const SHT_PROGBITS = 1;
const SHT_STRTAB = 3;
const SHT_RELA = 4;
const SHT_DYNSYM = 11;
const SHF_ALLOC = 0x2n;
const SHF_EXECINSTR = 0x4n;
const DT_NULL = 0n;
const DT_PLTRELSZ = 2n;
const DT_PLTGOT = 3n;
const DT_HASH = 4n;
const DT_STRTAB = 5n;
const DT_SYMTAB = 6n;
const DT_RELA = 7n;
const DT_RELAENT = 9n;
const DT_STRSZ = 10n;
const DT_SYMENT = 11n;
const DT_PLTREL = 20n;
const DT_JMPREL = 23n;
const R_AARCH64_JUMP_SLOT = 1026n;

const RESOLVER_OFF = 0x180;
const RESOLVER = BASE + BigInt(RESOLVER_OFF);
const DYNAMIC_OFF = 0x300;
const JMPREL_OFF = 0x400;
const DYNSYM_OFF = 0x480;
const DYNSTR_OFF = 0x520;
const HASH_OFF = 0x580;
const GOT_OFF = 0x600;
const GOT = BASE + BigInt(GOT_OFF);
const SHSTR_OFF = 0x680;
const SHOFF = 0x700;

function writeU32(view, offset, value) { view.setUint32(offset, Number(value) >>> 0, true); }
function writeU64(view, offset, value) { view.setBigUint64(offset, BigInt(value), true); }
function writeI64(view, offset, value) { view.setBigInt64(offset, BigInt(value), true); }

function adrpX16SamePage() { return 0x90000010; }
function ldrX17FromX16(byteOffset) {
  assert.equal(byteOffset % 8, 0);
  return (0xf9400000 | ((byteOffset / 8) << 10) | (16 << 5) | 17) >>> 0;
}
function addX16X16(byteOffset) {
  assert.ok(byteOffset >= 0 && byteOffset <= 0xfff);
  return (0x91000000 | (byteOffset << 10) | (16 << 5) | 16) >>> 0;
}
function brX17() { return 0xd61f0220; }

function writeTail(view, offset, gotAddress) {
  const pageOffset = Number(gotAddress - BASE);
  writeU32(view, offset, adrpX16SamePage());
  writeU32(view, offset + 4, ldrX17FromX16(pageOffset));
  writeU32(view, offset + 8, addX16X16(pageOffset));
  writeU32(view, offset + 12, brX17());
}

function writeResolver(view, offset, gotAddress = GOT + 0x10n) {
  writeU32(view, offset, 0xa9bf7bf0);
  writeTail(view, offset + 4, gotAddress);
  writeU32(view, offset + 20, 0xd503201f);
  writeU32(view, offset + 24, 0xd503201f);
  writeU32(view, offset + 28, 0xd503201f);
}

function encodeStringTable(names) {
  const parts = ['\0'];
  const offsets = new Map();
  let cursor = 1;
  for (const name of names) {
    offsets.set(name, cursor);
    parts.push(name, '\0');
    cursor += name.length + 1;
  }
  return { bytes: new TextEncoder().encode(parts.join('')), offsets };
}

function buildAarch64PltElf({
  symbolNames = ['strlen', 'malloc', 'fabs'],
  sectionless = false,
  corruptNop = false,
  zeroSymIndexAt = -1,
  largeImage = false,
} = {}) {
  const totalSize = largeImage ? 0x130000 : 0x900;
  const bytes = new Uint8Array(totalSize);
  const view = new DataView(bytes.buffer);
  const jumpSlots = symbolNames.map((_, i) => GOT + 0x18n + 8n * BigInt(i));

  const { bytes: dynstr, offsets: dynstrOff } = encodeStringTable(symbolNames);
  const { bytes: shstr, offsets: shName } = encodeStringTable(['.plt', '.dynsym', '.dynstr', '.rela.plt', '.shstrtab']);

  // ELF64 header (little-endian AArch64 ET_DYN)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0], 0);
  view.setUint16(16, 3, true);
  view.setUint16(18, EM_AARCH64, true);
  writeU32(view, 20, 1);
  writeU64(view, 24, 0n);
  writeU64(view, 32, 64n);
  writeU64(view, 40, sectionless ? 0n : BigInt(SHOFF));
  view.setUint16(52, 64, true);
  view.setUint16(54, 56, true);
  view.setUint16(56, 2, true);
  view.setUint16(58, 64, true);
  view.setUint16(60, sectionless ? 0 : 6, true);
  view.setUint16(62, sectionless ? 0 : 5, true);

  const phdr = (index, type, flags, fileOffset, address, fileSize, memorySize) => {
    const p = 64 + index * 56;
    writeU32(view, p, type);
    writeU32(view, p + 4, flags);
    writeU64(view, p + 8, BigInt(fileOffset));
    writeU64(view, p + 16, address);
    writeU64(view, p + 24, address);
    writeU64(view, p + 32, BigInt(fileSize));
    writeU64(view, p + 40, BigInt(memorySize));
    writeU64(view, p + 48, type === PT_LOAD ? 0x1000n : 8n);
  };
  phdr(0, PT_LOAD, 7, 0, BASE, bytes.length, bytes.length);

  const dynamic = [
    [DT_PLTGOT, GOT],
    [DT_PLTRELSZ, BigInt(jumpSlots.length * 24)],
    [DT_RELAENT, 24n],
    [DT_PLTREL, DT_RELA],
    [DT_JMPREL, BASE + BigInt(JMPREL_OFF)],
    [DT_SYMTAB, BASE + BigInt(DYNSYM_OFF)],
    [DT_SYMENT, 24n],
    [DT_STRTAB, BASE + BigInt(DYNSTR_OFF)],
    [DT_STRSZ, BigInt(dynstr.length)],
    [DT_HASH, BASE + BigInt(HASH_OFF)],
    [DT_NULL, 0n],
  ];
  phdr(1, PT_DYNAMIC, 6, DYNAMIC_OFF, BASE + BigInt(DYNAMIC_OFF), dynamic.length * 16, dynamic.length * 16);
  dynamic.forEach(([tag, value], index) => {
    const p = DYNAMIC_OFF + index * 16;
    writeI64(view, p, tag);
    writeU64(view, p + 8, value);
  });

  // PLT0 + thunks
  writeResolver(view, RESOLVER_OFF, GOT + 0x10n);
  if (corruptNop) writeU32(view, RESOLVER_OFF + 24, 0xd503209f);
  for (let i = 0; i < jumpSlots.length; i++) {
    writeTail(view, RESOLVER_OFF + 32 + i * 16, jumpSlots[i]);
    const p = JMPREL_OFF + i * 24;
    const symIdx = i === zeroSymIndexAt ? 0n : BigInt(i + 1);
    writeU64(view, p, jumpSlots[i]);
    writeU64(view, p + 8, (symIdx << 32n) | R_AARCH64_JUMP_SLOT);
    writeI64(view, p + 16, 0n);
    if (largeImage) {
      writeU64(view, Number(jumpSlots[i] - BASE), RESOLVER);
    }
  }

  // .dynsym: index 0 = STN_UNDEF, 1..N = undefined global STT_FUNC imports
  const symCount = symbolNames.length + 1;
  for (let i = 0; i < symbolNames.length; i++) {
    const p = DYNSYM_OFF + (i + 1) * 24;
    writeU32(view, p, dynstrOff.get(symbolNames[i]));
    bytes[p + 4] = (1 << 4) | 2; // STB_GLOBAL | STT_FUNC
    bytes[p + 5] = 0;
    view.setUint16(p + 6, 0, true); // SHN_UNDEF
    writeU64(view, p + 8, 0n);
    writeU64(view, p + 16, 0n);
  }
  bytes.set(dynstr, DYNSTR_OFF);

  // Minimal SysV DT_HASH (nbucket=1, nchain=symCount)
  writeU32(view, HASH_OFF, 1);
  writeU32(view, HASH_OFF + 4, symCount);

  if (!sectionless) {
    bytes.set(shstr, SHSTR_OFF);
    const shdr = (index, { name = '', type = 0, flags = 0n, addr = 0n, offset = 0n, size = 0n, link = 0, entsize = 0n } = {}) => {
      const p = SHOFF + index * 64;
      writeU32(view, p, name ? shName.get(name) : 0);
      writeU32(view, p + 4, type);
      writeU64(view, p + 8, flags);
      writeU64(view, p + 16, addr);
      writeU64(view, p + 24, offset);
      writeU64(view, p + 32, size);
      writeU32(view, p + 40, link);
      writeU64(view, p + 48, 8n);
      writeU64(view, p + 56, entsize);
    };
    shdr(0);
    shdr(1, { name: '.plt', type: SHT_PROGBITS, flags: SHF_ALLOC | SHF_EXECINSTR, addr: RESOLVER, offset: BigInt(RESOLVER_OFF), size: BigInt(32 + jumpSlots.length * 16) });
    shdr(2, { name: '.dynsym', type: SHT_DYNSYM, flags: SHF_ALLOC, addr: BASE + BigInt(DYNSYM_OFF), offset: BigInt(DYNSYM_OFF), size: BigInt(symCount * 24), link: 3, entsize: 24n });
    shdr(3, { name: '.dynstr', type: SHT_STRTAB, flags: SHF_ALLOC, addr: BASE + BigInt(DYNSTR_OFF), offset: BigInt(DYNSTR_OFF), size: BigInt(dynstr.length) });
    shdr(4, { name: '.rela.plt', type: SHT_RELA, flags: SHF_ALLOC, addr: BASE + BigInt(JMPREL_OFF), offset: BigInt(JMPREL_OFF), size: BigInt(jumpSlots.length * 24), link: 2, entsize: 24n });
    shdr(5, { name: '.shstrtab', type: SHT_STRTAB, offset: BigInt(SHSTR_OFF), size: BigInt(shstr.length) });
  }

  return { bytes, jumpSlots, symbolNames };
}

test('synthetic stripped AArch64 ELF registers stub symbols for each proven PLT thunk', () => {
  const { bytes, jumpSlots, symbolNames } = buildAarch64PltElf();
  const image = parseELF(bytes);

  assert.deepEqual(image.metadata.aarch64PltResolver, { address: RESOLVER, source: 'elf-plt-structure' });
  assert.deepEqual(image.functions.map((fn) => fn.address), [RESOLVER], 'thunks must not become function seeds');

  const pltStubs = image.symbols.filter((sym) => sym.source === 'elf-plt-structure');
  assert.equal(pltStubs.length, symbolNames.length);

  const analysis = analysisFromBinaryImage(image);
  const symbolIndex = new SymbolIndex({ ...analysis });

  for (let i = 0; i < symbolNames.length; i++) {
    const thunkAddress = RESOLVER + 32n + 16n * BigInt(i);
    const stub = pltStubs.find((sym) => sym.address === thunkAddress);
    assert.ok(stub, `expected PLT stub symbol at 0x${thunkAddress.toString(16)}`);
    assert.equal(stub.name, symbolNames[i]);
    assert.equal(stub.kind, 'stub');
    assert.equal(stub.stub, true);
    assert.equal(stub.defined, true);
    assert.equal(stub.size, 16n);
    assert.equal(stub.gotAddress, jumpSlots[i]);
    assert.equal(symbolIndex.nameAt(thunkAddress), symbolNames[i]);
  }
});

test('STT_FILE cannot name an AArch64 thunk through PT_DYNAMIC', () => {
  for (const sectionless of [false, true]) {
    const { bytes, symbolNames } = buildAarch64PltElf({ sectionless });
    bytes[DYNSYM_OFF + 24 + 4] = 4; // STB_LOCAL | STT_FILE in slot 1
    const index = new SymbolIndex({ ...analysisFromBinaryImage(parseELF(bytes)) });
    assert.notEqual(index.nameAt(RESOLVER + 32n), symbolNames[0]);
    assert.equal(index.nameAt(RESOLVER + 48n), symbolNames[1]);
  }
});

test('sectionless AArch64 ELF resolves PLT thunk symbols via PT_DYNAMIC', () => {
  const { bytes, symbolNames } = buildAarch64PltElf({ sectionless: true });
  const image = parseELF(bytes);
  const symbolIndex = new SymbolIndex({ ...analysisFromBinaryImage(image) });

  for (let i = 0; i < symbolNames.length; i++) {
    const thunkAddress = RESOLVER + 32n + 16n * BigInt(i);
    assert.equal(symbolIndex.nameAt(thunkAddress), symbolNames[i]);
  }
});

test('large GOT-anchored AArch64 ELF resolves PLT thunk symbols', () => {
  const { bytes, symbolNames } = buildAarch64PltElf({ largeImage: true });
  const image = parseELF(bytes);
  assert.equal(image.metadata.aarch64PltResolver?.candidate, 'got-initial-value');
  const symbolIndex = new SymbolIndex({ ...analysisFromBinaryImage(image) });

  for (let i = 0; i < symbolNames.length; i++) {
    const thunkAddress = RESOLVER + 32n + 16n * BigInt(i);
    assert.equal(symbolIndex.nameAt(thunkAddress), symbolNames[i]);
  }
});

test('fail-closed: broken PLT structure registers no PLT thunk symbols and STN_UNDEF index is skipped', () => {
  const broken = parseELF(buildAarch64PltElf({ corruptNop: true }).bytes);
  assert.equal(broken.metadata.aarch64PltResolver, undefined);
  assert.equal(broken.symbols.filter((sym) => sym.source === 'elf-plt-structure').length, 0);

  const withUndef = parseELF(buildAarch64PltElf({ zeroSymIndexAt: 1 }).bytes);
  const symbolIndex = new SymbolIndex({ ...analysisFromBinaryImage(withUndef) });
  assert.equal(symbolIndex.nameAt(RESOLVER + 32n), 'strlen');
  assert.equal(symbolIndex.nameAt(RESOLVER + 48n), null);
  assert.equal(symbolIndex.nameAt(RESOLVER + 64n), 'fabs');
});

test('real codefuse-arm64 ELF resolves all PLT thunks and decompile uses real name and prototype', () => {
  const fixturePath = path.resolve('benchmarks/public/codefuse-arm64/inputs/00289a98b1c3c1d8f8a8ebc3d8938d20db9d0b40c0c30cac1fb6573e03d2e604.bin');
  const bytes = fs.readFileSync(fixturePath);
  const image = parseELF(bytes);
  const pltAddr = image.metadata.aarch64PltResolver?.address;
  assert.equal(typeof pltAddr, 'bigint');

  const symbolIndex = new SymbolIndex({ ...analysisFromBinaryImage(image) });
  const symbolFor = (addr) => symbolIndex.nameAt(addr) || null;

  const jumpRelocs = image.relocations.filter((rel) => Number(rel.type) === Number(R_AARCH64_JUMP_SLOT));
  assert.ok(jumpRelocs.length > 0);
  for (let i = 0; i < jumpRelocs.length; i++) {
    const thunkAddress = pltAddr + 32n + 16n * BigInt(i);
    assert.equal(symbolFor(thunkAddress), jumpRelocs[i].symbol, `thunk ${i} should resolve to ${jumpRelocs[i].symbol}`);
  }

  const strlenIndex = jumpRelocs.findIndex((rel) => rel.symbol === 'strlen');
  assert.ok(strlenIndex >= 0, 'fixture should import strlen');
  const strlenThunk = pltAddr + 32n + 16n * BigInt(strlenIndex);
  const callerBase = 0x2000n;
  const raw = [
    { row: 0, addr: callerBase, mn: 'stp', ops: 'x29, x30, [sp, #-16]!' },
    { row: 1, addr: callerBase + 4n, mn: 'mov', ops: 'x29, sp' },
    { row: 2, addr: callerBase + 8n, mn: 'bl', ops: `#0x${strlenThunk.toString(16)}` },
    { row: 3, addr: callerBase + 12n, mn: 'ldp', ops: 'x29, x30, [sp], #16' },
    { row: 4, addr: callerBase + 16n, mn: 'ret', ops: '' },
  ];
  const model = buildSemanticModel(raw, {
    startRow: 0,
    endRow: 4,
    symbolFor,
    rowOfAddress: (a) => (a >= callerBase && a <= callerBase + 16n ? Number((a - callerBase) / 4n) : -1),
    name: 'caller_strlen',
  });
  const dec = decompile(model, { symbolFor, arch: 'arm64' });
  const output = dec.lines ? dec.lines.map((l) => l.text).join('\n') : String(dec.code || '');
  assert.match(output, /\bstrlen\s*\(/, 'decompile output should call strlen by name');
  assert.doesNotMatch(output, new RegExp(`sub_${strlenThunk.toString(16)}`, 'i'), 'decompile output must not fall back to sub_<HEX>');
});

test('REG-IR-LIBC-PROTOTYPES: a stale or local name does not establish a hosted C declaration', () => {
  for (const sectionless of [false, true]) {
    const { bytes } = buildAarch64PltElf({ sectionless, symbolNames:['malloc','strlen'] });
    const baseAddr = 0x1000n;
    const target = RESOLVER + 32n;
    const bl = Number(((target - (baseAddr + 4n)) / 4n) & 0x03ffffffn);
    const words = [0xa9bf7bfd, (0x94000000 | bl) >>> 0, 0xa8c17bfd, 0xd65f03c0];
    const run = fileBytes => {
      resetHexEngineForTest();
      const dec = wasmDecompileArm64Function({ words, baseAddr, funcName:'alloc',
        fileBytes, symbolFor:addr => addr === target ? 'malloc' : null, allowHelperInlining:false });
      assert.ok(dec?.pseudocode);
      return dec.pseudocode;
    };
    const decl = /extern void\* malloc\(__SIZE_TYPE__\);/;
    assert.match(run(bytes), decl);
    const unrelated = buildAarch64PltElf({ sectionless, symbolNames:['strlen','malloc'] });
    assert.doesNotMatch(run(unrelated.bytes), decl);
    assert.doesNotMatch(run(null), decl);
  }
});

test('verified ELF math imports preserve fixed float prototypes with or without section headers', () => {
  for (const sectionless of [false, true]) {
    resetHexEngineForTest();
    const { bytes } = buildAarch64PltElf({ sectionless, symbolNames: ['j0f', 'lgammaf_r'] });
    const image = parseELF(bytes);
    const index = new SymbolIndex({ ...analysisFromBinaryImage(image) });
    const baseAddr = 0x1000n;
    for (const [i, name] of ['j0f', 'lgammaf_r'].entries()) {
      const target = RESOLVER + 32n + BigInt(i) * 16n;
      assert.equal(index.nameAt(target), name);
      const bl = Number(((target - (baseAddr + 8n)) / 4n) & 0x03ffffffn);
      const words = [0xa9bf7bfd, 0x1e204000, (0x94000000 | bl) >>> 0, 0xa8c17bfd, 0xd65f03c0];
      const result = wasmDecompileArm64Function({ words, baseAddr, funcName: 'call_' + name,
        fileBytes: bytes, symbolFor: addr => index.nameAt(addr) || null, allowHelperInlining: false });
      assert.ok(result?.pseudocode, 'WASM must emit a typed caller for ' + name);
      const expected = name === 'j0f' ? /extern float j0f\(float\);/ : /extern float lgammaf_r\(float, int32_t\s*\*\);/;
      assert.match(result.pseudocode, expected);
      // Byte identity is revalidated from the ELF itself, not JS object identity.
      const copied = wasmDecompileArm64Function({ words, baseAddr, funcName: 'call_' + name,
        fileBytes: bytes.slice(), symbolFor: addr => index.nameAt(addr) || null, allowHelperInlining: false });
      assert.match(copied?.pseudocode || '', expected);
      // Registration failure must be equivalent to the unresolved-symbol
      // control, even for an address that has authenticated PLT evidence.
      const common = { words, baseAddr, funcName: 'rejected_import', fileBytes: bytes,
        allowHelperInlining: false };
      const unresolved = wasmDecompileArm64Function(common);
      const rejected = wasmDecompileArm64Function({ ...common,
        symbolFor: addr => addr === target ? 'X'.repeat(512) : null });
      assert.equal(rejected?.pseudocode ?? null, unresolved?.pseudocode ?? null);
    }
  }
});

test('range-backed ELF math import evidence survives full read and structured clone; patched evidence is rejected', async () => {
  for (const sectionless of [false, true]) {
    const { bytes } = buildAarch64PltElf({ sectionless, symbolNames: ['j0f', 'lgammaf_r'] });
    const blob = new Blob([bytes]);
    const image = await parseSourceRanges(new BlobByteSource(blob), parseELF);
    assert.equal(image.metadata.sourceBacked, true);
    const index = new SymbolIndex({ ...analysisFromBinaryImage(image) });
    const full = structuredClone(new Uint8Array(await blob.arrayBuffer()));
    assert.notEqual(full, bytes);
    const baseAddr = 0x1000n;
    for (const [i, name] of ['j0f', 'lgammaf_r'].entries()) {
      const target = RESOLVER + 32n + BigInt(i) * 16n;
      assert.equal(index.nameAt(target), name);
      const bl = Number(((target - (baseAddr + 8n)) / 4n) & 0x03ffffffn);
      const words = [0xa9bf7bfd, 0x1e204000, (0x94000000 | bl) >>> 0, 0xa8c17bfd, 0xd65f03c0];
      const expected = name === 'j0f' ? /extern float j0f\(float\);/ : /extern float lgammaf_r\(float, int32_t\s*\*\);/;
      const run = fileBytes => {
        resetHexEngineForTest();
        return wasmDecompileArm64Function({ words, baseAddr, funcName:'call_'+name,
          fileBytes, symbolFor:addr=>index.nameAt(addr)||null, allowHelperInlining:false });
      };
      const positive = run(full);
      assert.ok(positive?.pseudocode);
      assert.match(positive.pseudocode, expected);
      // The same symbol callback may still contain the original loader's name.
      // Neither an unrelated image nor an in-place patch may inherit its proof.
      const unrelated = buildAarch64PltElf({sectionless, symbolNames:['strlen','malloc']}).bytes;
      const wrong = run(unrelated);
      assert.doesNotMatch(wrong?.pseudocode || '', expected);
      const patched = full.slice();
      new DataView(patched.buffer, patched.byteOffset, patched.byteLength).setUint32(RESOLVER_OFF+24,0xd503209f,true);
      const broken = run(patched);
      assert.doesNotMatch(broken?.pseudocode || '', expected);
      const previous = patched.slice();
      previous.set(full);
      assert.match(run(previous)?.pseudocode || '',expected);
      previous.set(patched);
      assert.doesNotMatch(run(previous)?.pseudocode || '',expected);
    }
  }
});

test('name registration failure and rejected verified import never permit caller-local prototype inference', () => {
  const calls=[];
  let status=1,protoStatus=0;
  const ex={
    hex_engine_user_ctx_add_name(...args){calls.push(['name',...args]);return status;},
    hex_engine_user_ctx_add_call_proto(...args){calls.push(['proto',...args]);return protoStatus;}
  };
  const buf={ptr:8,len:3};
  let evidenceCalls=0;
  const verified=()=>{evidenceCalls++;return true;};
  assert.equal(registerDecompileTarget(ex,0x1000n,buf,verified),false);
  assert.equal(evidenceCalls,0);
  assert.deepEqual(calls.map(c=>c[0]),['name']);
  status=0;calls.length=0;
  assert.equal(registerDecompileTarget(ex,0x1000n,buf,()=>false),true);
  assert.deepEqual(calls.map(c=>c[0]),['name']);
  calls.length=0;
  assert.equal(registerDecompileTarget(ex,0x1000n,buf,verified),false);
  assert.deepEqual(calls.map(c=>c[0]),['name','proto']);
  assert.deepEqual(calls[1],['proto',0x1000n,0,9,6,0,0]);
  calls.length=0;protoStatus=1;
  assert.equal(registerDecompileTarget(ex,0x1000n,buf,verified),false);
  assert.deepEqual(calls.map(c=>c[0]),['name','proto']);
  calls.length=0;
  assert.equal(registerDecompileTarget(ex,0x1000n,null,verified),false);
  assert.deepEqual(calls,[]);
});

test('verifiedElfPltImports hardening: duplicate identical PT_LOAD accepted; invalid PT_LOAD, truncated .dynstr, st_shndx!=0, duplicate PT_DYNAMIC, and .dynsym table overflow rejected', () => {
  const { bytes } = buildAarch64PltElf({ sectionless: true, symbolNames: ['j0f', 'lgammaf_r'] });
  const target = RESOLVER + 32n;
  const baseAddr = 0x1000n;
  const bl = Number(((target - (baseAddr + 8n)) / 4n) & 0x03ffffffn);
  const words = [0xa9bf7bfd, 0x1e204000, (0x94000000 | bl) >>> 0, 0xa8c17bfd, 0xd65f03c0];
  const expected = /extern float j0f\(float\);/;
  const run = (fileBytes) => {
    resetHexEngineForTest();
    return wasmDecompileArm64Function({
      words,
      baseAddr,
      funcName: 'call_j0f_hardening',
      fileBytes,
      symbolFor: (addr) => (addr === target ? 'j0f' : null),
      allowHelperInlining: false,
    });
  };

  // Baseline valid sectionless ELF authenticates j0f
  assert.match(run(bytes)?.pseudocode || '', expected);

  // 1. Identical duplicate PT_LOAD mapping is accepted (parity with elf-core-original.js)
  const dupIdenticalLoad = bytes.slice();
  const dupLoadDv = new DataView(dupIdenticalLoad.buffer, dupIdenticalLoad.byteOffset, dupIdenticalLoad.byteLength);
  // e_phnum = 3: phdr 0 = PT_LOAD, phdr 1 = PT_DYNAMIC, phdr 2 = identical copy of phdr 0 (64 + 112 = 176 < RESOLVER_OFF=0x180)
  dupLoadDv.setUint16(56, 3, true);
  dupIdenticalLoad.set(dupIdenticalLoad.subarray(64, 64 + 56), 64 + 112);
  assert.match(run(dupIdenticalLoad)?.pseudocode || '', expected);

  // 2. Invalid PT_LOAD with p_memsz < p_filesz must fail closed
  const badMemsz = bytes.slice();
  const badMemszDv = new DataView(badMemsz.buffer, badMemsz.byteOffset, badMemsz.byteLength);
  // phdr 0 p_memsz is at offset 64 + 40
  badMemszDv.setBigUint64(64 + 40, BigInt(badMemsz.length - 16), true);
  assert.doesNotMatch(run(badMemsz)?.pseudocode || '', expected);

  // 3. Non-NUL-terminated / truncated .dynstr (DT_STRSZ stops before NUL of "j0f")
  const truncDynstr = bytes.slice();
  const truncDv = new DataView(truncDynstr.buffer, truncDynstr.byteOffset, truncDynstr.byteLength);
  for (let p = DYNAMIC_OFF; p + 16 <= truncDynstr.length; p += 16) {
    const tag = truncDv.getBigInt64(p, true);
    if (tag === DT_NULL) break;
    if (tag === DT_STRSZ) {
      // "\0j0f" is 4 bytes (offset 1..3), NUL is at offset 4; set DT_STRSZ = 4 to truncate NUL.
      truncDv.setBigUint64(p + 8, 4n, true);
      break;
    }
  }
  assert.doesNotMatch(run(truncDynstr)?.pseudocode || '', expected);

  // 4. Defined local/exported symbol (st_shndx !== SHN_UNDEF) must not be trusted as external math import
  const definedSym = bytes.slice();
  const definedDv = new DataView(definedSym.buffer, definedSym.byteOffset, definedSym.byteLength);
  // .dynsym entry 1 is j0f; st_shndx is at offset +6
  definedDv.setUint16(DYNSYM_OFF + 24 + 6, 1, true);
  assert.doesNotMatch(run(definedSym)?.pseudocode || '', expected);

  // 5. Duplicate PT_DYNAMIC program headers must fail closed
  const dupDyn = bytes.slice();
  const dupDv = new DataView(dupDyn.buffer, dupDyn.byteOffset, dupDyn.byteLength);
  dupDv.setUint16(56, 3, true);
  dupDyn.set(dupDyn.subarray(64 + 56, 64 + 112), 64 + 112);
  assert.doesNotMatch(run(dupDyn)?.pseudocode || '', expected);

  // 6. .dynsym lookup past subsequent dynamic table boundary (without DT_HASH/DT_SYMTABSZ) must fail closed
  const symOverflow = bytes.slice();
  const symOvDv = new DataView(symOverflow.buffer, symOverflow.byteOffset, symOverflow.byteLength);
  // Point DT_HASH to a location right after STN_UNDEF (DYNSYM_OFF + 24) and change DT_HASH tag to DT_GNU_HASH
  // so no DT_HASH nchain applies, while DT_GNU_HASH caps .dynsym capacity to 1 entry (index 0 only).
  for (let p = DYNAMIC_OFF; p + 16 <= symOverflow.length; p += 16) {
    const tag = symOvDv.getBigInt64(p, true);
    if (tag === DT_NULL) break;
    if (tag === DT_HASH) {
      symOvDv.setBigInt64(p, 0x6ffffef5n, true); // DT_GNU_HASH
      symOvDv.setBigUint64(p + 8, BASE + BigInt(DYNSYM_OFF + 24), true);
      break;
    }
  }
  assert.doesNotMatch(run(symOverflow)?.pseudocode || '', expected);
});

// REG-ELF-A64-STARTUP: keep the real program headers, FDEs, relocations and
// code. Hide SHT_SYMTAB from the loader, retaining it only as the oracle.
function strippedStartupFixture() {
  const bytes = fs.readFileSync('benchmarks/public/codefuse-arm64/inputs/00289a98b1c3c1d8f8a8ebc3d8938d20db9d0b40c0c30cac1fb6573e03d2e604.bin');
  const original = parseELF(bytes);
  const names = ['main', '_start', '_init', 'call_weak_fn', '_fini'];
  const symbols = Object.fromEntries(names.map(name => [name, original.functions.find(f => f.name === name)]));
  const shoff = Number(bytes.readBigUInt64LE(40));
  const shentsize = bytes.readUInt16LE(58);
  for (let i = 0; i < bytes.readUInt16LE(60); i++) {
    const p = shoff + i * shentsize;
    if (bytes.readUInt32LE(p + 4) === 2) bytes.fill(0, p, p + shentsize);
  }
  return { original, bytes, symbols };
}

test('REG-ELF-A64-STARTUP recovers a stripped glibc PIE from entry, DT_INIT, PLT and relocation evidence', async () => {
  const { original, bytes, symbols } = strippedStartupFixture();
  assert.ok(symbols.main.address < symbols._start.address);
  const manual = parseELF(bytes, { _engine:'js' });
  assert.equal(manual.functions.some(f => f.address === symbols.call_weak_fn.address), false);
  assert.equal(manual.functions.find(f => f.address === symbols.main.address).name, null);
  assert.equal(original.symbols.some(s => s.source === 'elf-aarch64-startup'), false);
  const ranged = await parseSourceRanges(new BlobByteSource(new Blob([bytes])), parseELF, {}, { pageSize:512 });
  for (const image of [parseELF(bytes), parseELF(bytes, { _engine:'wasm' }), ranged]) {
    assert.equal(image.symbols.some(s => s.source === 'symtab'), false);
    const index = new SymbolIndex(analysisFromBinaryImage(image));
    for (const { name, address, size } of Object.values(symbols)) {
      const seed = image.functions.find(f => f.address === address);
      assert.equal(seed?.name, name);
      assert.equal(seed.size, size);
      assert.equal(index.nameAt(address), name);
    }
    assert.deepEqual(image.functions.map(f => f.address), [...manual.functions.map(f => f.address),
      symbols.call_weak_fn.address].sort((a, b) => Number(a-b)));
    assert.equal(image.functions.find(f => f.name === 'main').source, 'unwind');
    assert.equal(image.symbols.filter(s => s.source === 'elf-aarch64-startup').length, 5);
  }
});

test('REG-ELF-A64-STARTUP rejects incorrect calls, overwritten X0, interior pointers and weak decoys independently', () => {
  const { original, bytes, symbols } = strippedStartupFixture();
  const offset = (name, delta) => Number(original.addressToOffset(symbols[name].address)) + delta;
  const check = (patch, missing, retained) => {
    const copy = Buffer.from(bytes);
    patch(copy);
    const image = parseELF(copy);
    assert.equal(image.functions.some(f => f.name === missing), false, missing);
    assert.equal(image.functions.find(f => f.name === retained)?.address, symbols[retained].address);
    if (missing === 'call_weak_fn') assert.equal(image.functions.some(f => f.address === symbols[missing].address), false);
  };
  check(b => b.writeUInt32LE(0xd2800000, offset('_start', 40)), 'main', 'call_weak_fn'); // MOV X0,#0
  check(b => b.writeUInt32LE(0x94000000, offset('_start', 44)), 'main', 'call_weak_fn'); // BL .
  check(b => b.writeUInt32LE(0xf947f801, offset('_start', 32)), 'main', 'call_weak_fn'); // LDR X1
  const rela = original.sections.find(s => s.name === '.rela.dyn');
  const end = Number(rela.fileOffset + rela.size);
  let p = Number(rela.fileOffset);
  while (p < end && bytes.readBigUInt64LE(p+16) !== symbols.main.address) p += 24;
  assert.ok(p < end);
  check(b => b.writeBigUInt64LE(symbols.main.address + 4n, p+16), 'main', 'call_weak_fn');
  check(b => b.writeUInt32LE(1025, p+8), 'main', 'call_weak_fn');
  check(b => b.writeBigUInt64LE(bytes.readBigUInt64LE(p), p + 24), 'main', 'call_weak_fn'); // ambiguous slot
  const gmon = original.imports.find(i => i.name === '__gmon_start__');
  const dynsym = original.sections.find(s => s.index === gmon.tableIndex);
  check(b => b.writeUInt8(0x10, Number(dynsym.fileOffset) + gmon.symbolIndex * 24 + 4), 'call_weak_fn', 'main');
  check(b => b.writeUInt32LE(0x94000000, offset('_init', 12)), 'call_weak_fn', 'main');
  check(b => b.writeUInt32LE(0xb5000040, offset('call_weak_fn', 8)), 'call_weak_fn', 'main'); // CBNZ
  check(b => b.writeUInt32LE(0x14000000, offset('call_weak_fn', 12)), 'call_weak_fn', 'main');
  check(b => b.writeUInt32LE(0xf947f800, offset('call_weak_fn', 4)), 'call_weak_fn', 'main');
  check(b => b.writeUInt32LE(0xd503201f, offset('_fini', 16)), '_fini', 'main');
});

test('REG-ELF-A64-STARTUP partial metadata and an unavailable engine never infer labels in JS', () => {
  const { bytes } = strippedStartupFixture();
  const partial = parseELF(bytes, { relocationLimits:{ maxOutput:1 } });
  assert.equal(partial.symbols.some(s => s.source === 'elf-aarch64-startup'), false);
  const wasm = globalThis.WebAssembly;
  try {
    globalThis.WebAssembly = undefined;
    resetHexEngineForTest();
    assert.equal(parseELF(bytes).symbols.some(s => s.source === 'elf-aarch64-startup'), false);
    assert.throws(() => parseELF(bytes, { autoWasm:true }), { code:'AUTO_WASM_REQUIRED' });
  } finally {
    globalThis.WebAssembly = wasm;
    resetHexEngineForTest();
  }
});

test('REG-ELF-A64-STARTUP a redirected RELA section with the same count cannot replace runtime main', async () => {
  const { original, bytes, symbols } = strippedStartupFixture();
  const rela = original.sections.find(s => s.name === '.rela.dyn');
  const other = original.sections.find(s => s.name === '.rodata');
  const decoy = original.functions.find(f => f.name === 'register_tm_clones');
  assert.ok(other.size >= rela.size);
  const start = Number(rela.fileOffset);
  const copy = Number(other.fileOffset);
  const header = Number(bytes.readBigUInt64LE(40)) + rela.index * bytes.readUInt16LE(58);
  bytes.copy(bytes, copy, start, start + Number(rela.size));
  bytes.writeBigUInt64LE(other.address, header + 16);
  bytes.writeBigUInt64LE(other.fileOffset, header + 24);
  let p = 0;
  while (p < Number(rela.size) && bytes.readBigUInt64LE(start + p + 16) !== symbols.main.address) p += 24;
  assert.ok(p < Number(rela.size));
  bytes.writeBigUInt64LE(decoy.address, copy + p + 16);
  assert.equal(bytes.readBigUInt64LE(start + p + 16), symbols.main.address);
  const ranged = await parseSourceRanges(new BlobByteSource(new Blob([bytes])), parseELF, {}, { pageSize:512 });
  for (const image of [parseELF(bytes), ranged]) {
    assert.equal(image.metadata.elfMetadata.complete, true);
    assert.equal(image.metadata.programDynamic.relocations, 20);
    assert.equal(image.relocations.length, 20);
    assert.equal(image.relocations.find(r => r.address === bytes.readBigUInt64LE(start+p)).addend, decoy.address);
    assert.equal(image.functions.find(f => f.address === decoy.address).name, null);
    assert.equal(image.symbols.some(s => s.address === decoy.address && s.name === 'main'), false);
  }
});

test('REG-ELF-A64-STARTUP rejects alternate PLT, symbol and string tables even at valid mapped addresses', () => {
  const { original, bytes } = strippedStartupFixture();
  const other = original.sections.find(s => s.name === '.rodata');
  for (const name of ['.rela.plt', '.dynsym', '.dynstr']) {
    const source = original.sections.find(s => s.name === name);
    assert.ok(source.size <= other.size);
    const moved = Buffer.from(bytes);
    const header = Number(bytes.readBigUInt64LE(40)) + source.index * bytes.readUInt16LE(58);
    bytes.copy(moved, Number(other.fileOffset), Number(source.fileOffset), Number(source.fileOffset + source.size));
    moved.writeBigUInt64LE(other.address, header + 16);
    moved.writeBigUInt64LE(other.fileOffset, header + 24);
    const image = parseELF(moved);
    assert.equal(image.symbols.some(s => s.source === 'elf-aarch64-startup'), false, name);
  }
});
