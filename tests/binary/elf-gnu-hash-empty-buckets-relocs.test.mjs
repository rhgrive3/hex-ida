import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseProgramDynamic } from '../../js/binary/elf-dynamic.js';

const BASE = 0x400000n;
const DYNAMIC_OFFSET = 0x100;
const SYMTAB_OFFSET = 0x200;
const STRTAB_OFFSET = 0x300;
const GNU_HASH_OFFSET = 0x400;
const RELA_OFFSET = 0x460;
const DT_RELA = 7;
const DT_RELASZ = 8;
const DT_RELAENT = 9;
const DT_GNU_HASH = 0x6ffffef5;

function reader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    length: bytes.length,
    u8: (off) => view.getUint8(off),
    u16: (off) => view.getUint16(off, true),
    u32: (off) => view.getUint32(off, true),
    i32: (off) => view.getInt32(off, true),
    u64: (off) => view.getBigUint64(off, true),
    i64: (off) => view.getBigInt64(off, true),
    slice: (off, size) => bytes.slice(off, off + size),
    cstring(off, maxLength) {
      const end = Math.min(bytes.length, off + maxLength);
      let stop = off;
      while (stop < end && bytes[stop] !== 0) stop++;
      return new TextDecoder().decode(bytes.subarray(off, stop));
    },
  };
}

function putDynamic(view, index, tag, value) {
  const off = DYNAMIC_OFFSET + index * 16;
  view.setBigInt64(off, BigInt(tag), true);
  view.setBigUint64(off + 8, BigInt(value), true);
}

function buildEmptyGnuHashWithRelocs({ withDynsymSection = true } = {}) {
  const bytes = new Uint8Array(0x700);
  const view = new DataView(bytes.buffer);
  const str1 = '__libc_start_main';
  const str2 = '__gmon_start__';
  const strBytes = new TextEncoder().encode(`\0${str1}\0${str2}\0`);
  bytes.set(strBytes, STRTAB_OFFSET);

  putDynamic(view, 0, 5, BASE + BigInt(STRTAB_OFFSET)); // DT_STRTAB
  putDynamic(view, 1, 10, strBytes.length);             // DT_STRSZ
  putDynamic(view, 2, 6, BASE + BigInt(SYMTAB_OFFSET)); // DT_SYMTAB
  putDynamic(view, 3, 11, 24);                          // DT_SYMENT
  putDynamic(view, 4, DT_GNU_HASH, BASE + BigInt(GNU_HASH_OFFSET));
  putDynamic(view, 5, DT_RELA, BASE + BigInt(RELA_OFFSET));
  putDynamic(view, 6, DT_RELASZ, 2 * 24);
  putDynamic(view, 7, DT_RELAENT, 24);
  putDynamic(view, 8, 0, 0);                            // DT_NULL

  // 3 dynamic symbols: [0]=STN_UNDEF, [1]=__libc_start_main, [2]=__gmon_start__
  const sym1 = SYMTAB_OFFSET + 24;
  view.setUint32(sym1, 1, true);
  view.setUint8(sym1 + 4, 0x12); // STB_GLOBAL | STT_FUNC
  view.setUint16(sym1 + 6, 0, true);

  const sym2 = SYMTAB_OFFSET + 48;
  view.setUint32(sym2, 1 + str1.length + 1, true);
  view.setUint8(sym2 + 4, 0x22); // STB_WEAK | STT_FUNC
  view.setUint16(sym2 + 6, 0, true);

  // GNU hash header: nbuckets=1, symoffset=1, bloom_size=1, bucket[0]=0 (empty)
  view.setUint32(GNU_HASH_OFFSET, 1, true);
  view.setUint32(GNU_HASH_OFFSET + 4, 1, true);
  view.setUint32(GNU_HASH_OFFSET + 8, 1, true);
  view.setUint32(GNU_HASH_OFFSET + 12, 0, true);
  view.setBigUint64(GNU_HASH_OFFSET + 16, 0n, true);
  view.setUint32(GNU_HASH_OFFSET + 24, 0, true); // bucket[0] = 0

  // 2 relocations referencing sym index 1 and 2
  view.setBigUint64(RELA_OFFSET, BASE + 0x500n, true);
  view.setBigUint64(RELA_OFFSET + 8, (1n << 32n) | 6n, true); // R_X86_64_GLOB_DAT, sym 1
  view.setBigInt64(RELA_OFFSET + 16, 0n, true);

  view.setBigUint64(RELA_OFFSET + 24, BASE + 0x508n, true);
  view.setBigUint64(RELA_OFFSET + 32, (2n << 32n) | 6n, true); // R_X86_64_GLOB_DAT, sym 2
  view.setBigInt64(RELA_OFFSET + 40, 0n, true);

  const segment = {
    address: BASE,
    size: 0x700n,
    fileOffset: 0n,
    fileSize: 0x700n,
    perms: { read: true, write: true, execute: false },
  };
  const sections = withDynsymSection
    ? [{ name: '.dynsym', type: 11, address: BASE + BigInt(SYMTAB_OFFSET), size: 72n, entsize: 24n }]
    : [];
  const image = {
    warnings: [],
    libraries: [],
    metadata: { machine: 62 },
    segments: [segment],
    sections,
    symbols: [],
    imports: [],
    exports: [],
    functions: [],
    relocations: [],
    addressToOffset(address) {
      const delta = BigInt(address) - BASE;
      return delta >= 0n && delta < 0x700n ? Number(delta) : null;
    },
    sectionAt() { return null; },
    segmentAt(address) {
      const value = BigInt(address);
      return value >= BASE && value < BASE + 0x700n ? segment : null;
    },
  };
  const res = parseProgramDynamic(reader(bytes), [{ type: 2, offset: BigInt(DYNAMIC_OFFSET), filesz: 9n * 16n }], image, 64);
  assert.equal(res.parsed, true);
  return image;
}

test('HEX-03: empty DT_GNU_HASH buckets with .dynsym + relocations resolve all 3 dynamic symbols without false PT_DYNAMIC warning', () => {
  const image = buildEmptyGnuHashWithRelocs({ withDynsymSection: true });
  assert.equal(image.metadata.programDynamic.symbolCountSource, 'dynsym-section');
  assert.equal(image.metadata.programDynamic.symbolsDeclared, 3);
  assert.equal(image.warnings.some((w) => w.includes('relocation symbol index requires')), false);
  const names = image.symbols.map((s) => s.name);
  assert.ok(names.includes('__libc_start_main'));
  assert.ok(names.includes('__gmon_start__'));
});

test('HEX-03: sectionless ELF with empty DT_GNU_HASH buckets + relocations treats symoffset as lower bound without contradiction warning', () => {
  const image = buildEmptyGnuHashWithRelocs({ withDynsymSection: false });
  assert.equal(image.metadata.programDynamic.symbolCountSource, 'relocation-lower-bound');
  assert.equal(image.metadata.programDynamic.symbolsDeclared, 3);
  assert.equal(image.warnings.some((w) => w.includes('relocation symbol index requires')), false);
});

test('HEX-01: README.md does not contradict proprietary LICENSE with MIT claims', () => {
  const readme = fs.readFileSync('README.md', 'utf8');
  const license = fs.readFileSync('LICENSE', 'utf8');
  assert.match(license, /ALL RIGHTS RESERVED/i);
  assert.doesNotMatch(readme, /license-MIT/i);
  assert.doesNotMatch(readme, /\[MIT License\]\(LICENSE\)/);
});
