// PR #9993 lane J3 replay for ledger rows 223 (B6) and 224 (B8):
// js/binary/elf-dynamic-original.js parseProgramDynamic.  Crafted malformed
// PT_DYNAMIC images are fed to the shared pre-fix base blob c4db21d64 (identical
// for B6 base c0c2d426c and B8 base 7fd4d3082) and to the live parser.
//  223-H1 relocation symbol index without DT_SYMTAB / beyond the symbol count
//  224-H1 metadataLimits.records caps relocation output (and string refs)
//  224-H2 relocations:false + relrRelocations:true attaches only RELR records
//  224-H3 RELR implicit relative relocation gets a pointer-width target field
//  224-H4 DT_GNU_HASH header that is not file-backed reports onMalformed, so the
//         symbol count is not grounded on it
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/elf-dynamic-original.js';
const BASE = 0x400000n;
const SIZE = 0x700;
const DYN = 0x100, SYMTAB = 0x200, STRTAB = 0x300, GNU_HASH = 0x400, RELA = 0x460, RELR = 0x4c0;

function reader(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    length: bytes.length,
    u8: (o) => view.getUint8(o), u16: (o) => view.getUint16(o, true), u32: (o) => view.getUint32(o, true),
    i32: (o) => view.getInt32(o, true), u64: (o) => view.getBigUint64(o, true), i64: (o) => view.getBigInt64(o, true),
    slice: (o, n) => bytes.slice(o, o + n),
    cstring(o, max) { const e = Math.min(bytes.length, o + max); let s = o; while (s < e && bytes[s] !== 0) s++; return new TextDecoder().decode(bytes.subarray(o, s)); },
  };
}

function build({ symtab = true, relaSyms = [1, 2], relr = null, gnuHashVa = null, sections = true, strtabOff = STRTAB } = {}) {
  const bytes = new Uint8Array(SIZE);
  const view = new DataView(bytes.buffer);
  const strBytes = new TextEncoder().encode('\0__libc_start_main\0__gmon_start__\0');
  bytes.set(strBytes, strtabOff);
  const dyn = [];
  dyn.push([5, BASE + BigInt(strtabOff)], [10, strBytes.length]);
  if (symtab) dyn.push([6, BASE + BigInt(SYMTAB)], [11, 24]);
  dyn.push([0x6ffffef5, gnuHashVa ?? (BASE + BigInt(GNU_HASH))]);
  if (relaSyms.length) dyn.push([7, BASE + BigInt(RELA)], [8, relaSyms.length * 24], [9, 24]);
  if (relr) dyn.push([36, BASE + BigInt(RELR)], [35, relr.length * 8], [37, 8]);
  dyn.push([0, 0]);
  dyn.forEach(([tag, value], i) => { view.setBigInt64(DYN + i * 16, BigInt(tag), true); view.setBigUint64(DYN + i * 16 + 8, BigInt(value), true); });
  view.setUint32(SYMTAB + 24, 1, true); view.setUint8(SYMTAB + 28, 0x12);
  view.setUint32(SYMTAB + 48, 19, true); view.setUint8(SYMTAB + 52, 0x22);
  view.setUint32(GNU_HASH, 1, true); view.setUint32(GNU_HASH + 4, 1, true); view.setUint32(GNU_HASH + 8, 1, true);
  relaSyms.forEach((sym, i) => {
    view.setBigUint64(RELA + i * 24, BASE + 0x500n + BigInt(i * 8), true);
    view.setBigUint64(RELA + i * 24 + 8, (BigInt(sym) << 32n) | 6n, true);
  });
  (relr || []).forEach((address, i) => view.setBigUint64(RELR + i * 8, address, true));
  const segment = { address: BASE, size: BigInt(SIZE), fileOffset: 0n, fileSize: BigInt(SIZE), perms: { read: true, write: true, execute: false } };
  const image = {
    warnings: [], libraries: [], metadata: { machine: 62 }, bits: 64, segments: [segment],
    sections: sections ? [{ name: '.dynsym', type: 11, address: BASE + BigInt(SYMTAB), size: 72n, entsize: 24n }] : [],
    symbols: [], imports: [], exports: [], functions: [], relocations: [],
    addressToOffset(a) { const d = BigInt(a) - BASE; return d >= 0n && d < BigInt(SIZE) ? Number(d) : null; },
    sectionAt() { return null; },
    segmentAt(a) { const v = BigInt(a); return v >= BASE && v < BASE + BigInt(SIZE) ? segment : null; },
  };
  return { bytes, image, phdrs: [{ type: 2, offset: BigInt(DYN), filesz: BigInt(dyn.length * 16) }] };
}

function run(mod, fixture, opts = {}) {
  const { bytes, image, phdrs } = build(fixture);
  let error = null;
  try { mod.parseProgramDynamic(reader(bytes), phdrs, image, 64, opts); } catch (e) { error = String(e?.message || e); }
  const pd = image.metadata.programDynamic || {};
  return {
    error,
    relocs: image.relocations.map((r) => `${r.source}:${r.symbolIndex ?? '-'}`).join(','),
    imports: image.imports.length,
    complete: pd.complete ?? null,
    symbolCountSource: pd.symbolCountSource ?? null,
    warn: image.warnings.find((w) => /DT_SYMTAB|out of range|budget|crosses the end|GNU_HASH header/.test(w)) ?? null,
  };
}

function matrix(mod) {
  return {
    h223_no_symtab: run(mod, { symtab: false, sections: false }),
    h223_sym_out_of_range: run(mod, { relaSyms: [1, 7] }),
    ctl_in_range: run(mod, {}),
    h224_meta_records1: run(mod, {}, { metadataLimits: { records: 1 } }),
    ctl_meta_unbounded: run(mod, {}, { metadataLimits: {} }),
    h224_relr_only: run(mod, { relr: [BASE + 0x520n] }, { relocations: false, relrRelocations: true }),
    ctl_relocations_false: run(mod, { relr: [BASE + 0x520n] }, { relocations: false }),
    h224_relr_crosses_end: run(mod, { relr: [BASE + BigInt(SIZE) - 4n] }),
    ctl_relr_inside: run(mod, { relr: [BASE + 0x520n] }),
    h224_gnu_hash_unbacked: run(mod, { gnuHashVa: BASE + BigInt(SIZE) - 8n, sections: false, strtabOff: SYMTAB + 72 }),
    ctl_gnu_hash_zero_bloom: run(mod, { gnuHashVa: BASE + BigInt(SIZE) - 24n, sections: false, strtabOff: SYMTAB + 72 }),
    ctl_gnu_hash_valid_layout: run(mod, { sections: false, strtabOff: SYMTAB + 72 }),
  };
}

const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(24), '\n  base', JSON.stringify(base[k]), '\n  head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);

// Head assertions (malformed inputs fail closed, controls unchanged).
assert.equal(head.h223_no_symtab.relocs, '');
assert.match(head.h223_no_symtab.warn, /without DT_SYMTAB/);
assert.equal(head.h223_sym_out_of_range.relocs, 'PT_DYNAMIC-RELA:1');
assert.match(head.h223_sym_out_of_range.warn, /symbol index 7 is out of range \(symbol count 3\)/);
assert.equal(head.ctl_in_range.relocs, 'PT_DYNAMIC-RELA:1,PT_DYNAMIC-RELA:2');
assert.equal(head.h224_meta_records1.relocs, '');
assert.match(head.h224_meta_records1.warn, /relocation decode budget exceeded/);
assert.equal(head.ctl_meta_unbounded.relocs, head.ctl_in_range.relocs);
assert.equal(head.h224_relr_only.relocs, 'PT_DYNAMIC-RELR:0');
assert.equal(head.ctl_relocations_false.relocs, '');
assert.equal(head.h224_relr_crosses_end.relocs, 'PT_DYNAMIC-RELA:1,PT_DYNAMIC-RELA:2');
assert.match(head.h224_relr_crosses_end.warn, /crosses the end/);
assert.equal(head.ctl_relr_inside.relocs, 'PT_DYNAMIC-RELA:1,PT_DYNAMIC-RELA:2,PT_DYNAMIC-RELR:0');
assert.notEqual(head.h224_gnu_hash_unbacked.symbolCountSource, 'layout-heuristic');
assert.equal(base.h224_gnu_hash_unbacked.symbolCountSource, 'layout-heuristic');
const diverging = Object.keys(head).filter((k) => JSON.stringify(base[k]) !== JSON.stringify(head[k]));
const controls = Object.keys(head).filter((k) => k.startsWith('ctl_'));
assert.ok(controls.every((k) => !diverging.includes(k)), 'controls must be unchanged from base');
console.log(`diverging=${diverging.join(',')} controlsUnchanged=${controls.length}`);
