// PR #9993 lane J3 replay for ledger row 222 (js/binary/elf-core-original.js, batch 8).
// Crafted ELF64 files through parseELF: B8 base 7fd4d3082 vs live.
//  H1 .shstrtab extending beyond EOF is reported (base: silently returned with
//     no partial reason and unnamed sections).
//  H2 SHT_NOBITS .eh_frame_hdr / .eh_frame carry no file bytes and must not be
//     parsed as unwind tables.  The historical patch skipped the NOBITS section
//     and fell back to PT_GNU_EH_FRAME; current main (deliberate) records the
//     explicit partial reason `eh-frame-header:nobits` and does not fall back to
//     the program header (separate-debuginfo files keep NOBITS unwind sections
//     with stale program-header offsets).  Either way NOBITS bytes are never read.
//  H3 relrRelocations / relocationLimits / dynamicSymbolLimits are forwarded to
//     parseProgramDynamic (static: see elf-core-original.js parseELF call; the
//     RELR-only attach path itself is executed in repro-pr-9993-J3-223-224.mjs).
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/elf-core-original.js';

// sections: [{name,type,flags,addr,offset,size}], phdrs: [{type,offset,vaddr,filesz,memsz,flags}]
function buildElf({ sections, phdrs = [], payload = [], shstrtabSizeOverride = null, total = 0x800 }) {
  const bytes = new Uint8Array(total);
  const dv = new DataView(bytes.buffer);
  const names = ['', ...sections.map((s) => s.name), '.shstrtab'];
  const strtab = []; const nameOff = [];
  for (const n of names) { nameOff.push(strtab.length); strtab.push(...new TextEncoder().encode(n), 0); }
  const SHSTR_OFF = 0x400;
  bytes.set(strtab, SHSTR_OFF);
  for (const [off, data] of payload) bytes.set(data, off);
  const PH_OFF = 0x40, SH_OFF = 0x600;
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  dv.setUint16(16, 3, true); dv.setUint16(18, 62, true); dv.setUint32(20, 1, true);
  dv.setBigUint64(32, phdrs.length ? BigInt(PH_OFF) : 0n, true); dv.setBigUint64(40, BigInt(SH_OFF), true);
  dv.setUint16(52, 64, true); dv.setUint16(54, 56, true); dv.setUint16(56, phdrs.length, true);
  dv.setUint16(58, 64, true); dv.setUint16(60, sections.length + 2, true); dv.setUint16(62, sections.length + 1, true);
  phdrs.forEach((p, i) => {
    const o = PH_OFF + i * 56;
    dv.setUint32(o, p.type, true); dv.setUint32(o + 4, p.flags ?? 4, true);
    dv.setBigUint64(o + 8, BigInt(p.offset), true); dv.setBigUint64(o + 16, BigInt(p.vaddr), true); dv.setBigUint64(o + 24, BigInt(p.vaddr), true);
    dv.setBigUint64(o + 32, BigInt(p.filesz), true); dv.setBigUint64(o + 40, BigInt(p.memsz ?? p.filesz), true); dv.setBigUint64(o + 48, 8n, true);
  });
  const all = [...sections, { name: '.shstrtab', type: 3, flags: 0, addr: 0, offset: SHSTR_OFF, size: shstrtabSizeOverride ?? strtab.length }];
  all.forEach((s, i) => {
    const o = SH_OFF + (i + 1) * 64;
    dv.setUint32(o, nameOff[i + 1], true); dv.setUint32(o + 4, s.type, true); dv.setBigUint64(o + 8, BigInt(s.flags ?? 0), true);
    dv.setBigUint64(o + 16, BigInt(s.addr ?? 0), true); dv.setBigUint64(o + 24, BigInt(s.offset ?? 0), true); dv.setBigUint64(o + 32, BigInt(s.size ?? 0), true);
    dv.setBigUint64(o + 48, 1n, true);
  });
  return bytes;
}

function run(mod, bytes) {
  try {
    const image = mod.parseELF(bytes);
    return {
      reasons: (image.metadata.elfMetadata?.reasons || image.metadata.elfMetadataPartial?.reasons || []).filter((r) => /shstrtab|eh-frame/.test(r)).join(','),
      ehHdr: image.metadata.ehFrameHeader ? (image.metadata.ehFrameHeader.validation ?? 'parsed') : null,
      names: (image.sections || []).map((s) => s.name || '?').join(','),
      unwindSeeds: (image.functions || []).filter((f) => f.source === 'unwind').length,
    };
  } catch (e) { return { throws: String(e?.message || e).slice(0, 80) }; }
}

// A plausible .eh_frame_hdr image (version 1, pcrel|sdata4 eh_frame_ptr, udata4 count=1)
// placed at the bytes a NOBITS section header names, so a parser that reads NOBITS
// bytes observably consumes it.
const hdrBytes = Uint8Array.from([1, 0x1b, 0x03, 0x3b, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const text = { name: '.text', type: 1, flags: 6, addr: 0x1000, offset: 0x100, size: 0x40 };
const cases = {
  h1_shstrtab_past_eof: buildElf({ sections: [text], shstrtabSizeOverride: 0x1000 }),
  ctl_shstrtab_ok: buildElf({ sections: [text] }),
  h2_nobits_eh_frame_hdr: buildElf({ sections: [text, { name: '.eh_frame_hdr', type: 8, flags: 2, addr: 0x2000, offset: 0x300, size: hdrBytes.length }], payload: [[0x300, hdrBytes]] }),
  h2_nobits_with_pt_gnu_eh_frame: buildElf({ sections: [text, { name: '.eh_frame_hdr', type: 8, flags: 2, addr: 0x2000, offset: 0x300, size: hdrBytes.length }], phdrs: [{ type: 0x6474e550, offset: 0x300, vaddr: 0x2000, filesz: hdrBytes.length }], payload: [[0x300, hdrBytes]] }),
  ctl_progbits_eh_frame_hdr: buildElf({ sections: [text, { name: '.eh_frame_hdr', type: 1, flags: 2, addr: 0x2000, offset: 0x300, size: hdrBytes.length }], payload: [[0x300, hdrBytes]] }),
};
function matrix(mod) { return Object.fromEntries(Object.entries(cases).map(([k, b]) => [k, run(mod, b)])); }
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(28), '\n  base', JSON.stringify(base[k]), '\n  head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
assert.match(head.h1_shstrtab_past_eof.reasons, /shstrtab-out-of-bounds/);
assert.equal(base.h1_shstrtab_past_eof.reasons, '');
assert.match(head.h2_nobits_eh_frame_hdr.reasons, /eh-frame-header:nobits/);
assert.equal(head.h2_nobits_eh_frame_hdr.ehHdr, null, 'NOBITS bytes are never parsed');
assert.match(head.h2_nobits_with_pt_gnu_eh_frame.reasons, /eh-frame-header:nobits/);
assert.equal(head.h2_nobits_with_pt_gnu_eh_frame.ehHdr, null, 'current main does not fall back to PT_GNU_EH_FRAME');
for (const k of ['ctl_shstrtab_ok', 'ctl_progbits_eh_frame_hdr']) assert.deepEqual(base[k], head[k], k);
console.log('PR9993 J3 row 222: shstrtab EOF retained; NOBITS unwind contract reconciled');
