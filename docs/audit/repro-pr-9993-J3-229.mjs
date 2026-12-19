// PR #9993 lane J3 replay for ledger row 229 (js/binary/elf-unwind.js, batch 8).
// B8 base 7fd4d3082 vs live parser on crafted unwind inputs:
//  H1 SHT_NOBITS .eh_frame_hdr is never parsed (its offset names unrelated bytes)
//  H2 SHT_NOBITS .eh_frame section is never scanned by parseEhFrameSection
//  H3 SHT_NOBITS .eh_frame section never becomes the FDE validation domain
//  H4 header-driven FDE decoding uses the header address as DW_EH_PE_datarel base
//     even when the header comes from PT_GNU_EH_FRAME (no .eh_frame_hdr section)
//  H5 (static) range uses the raw encoded value; absptr/aligned values are
//     reduced modulo the address width.
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/elf-unwind.js';
const { ByteView } = await liveModule('js/binary/reader.js');
const { BinaryImage } = await liveModule('js/binary/model.js');

// fdeEnc: CIE 'zR' FDE pointer encoding; fdeInitialField: raw u32 stored in the FDE.
function fixture({ ehFrameType = 1, hdrSection = true, fdeEnc = 0x03, fdeInitialField = 0x1010n } = {}) {
  const bytes = new Uint8Array(0x300);
  const view = new DataView(bytes.buffer);
  const u8 = (o, x) => view.setUint8(o, x);
  const u32 = (o, x) => view.setUint32(o, Number(BigInt(x) & 0xffffffffn), true);
  let p = 0;
  u8(p++, 1); u8(p++, 0x03); u8(p++, 0x03); u8(p++, 0x03);
  u32(p, 0x2000n); p += 4; u32(p, 1); p += 4; u32(p, 0x1010n); p += 4; u32(p, 0x2020n); p += 4;
  p = 0x100;
  u32(p, 28); p += 4; u32(p, 0); p += 4; // CIE padded with DW_CFA_nop to reach the FDE at +0x20
  u8(p++, 1); u8(p++, 0x7a); u8(p++, 0x52); u8(p++, 0); u8(p++, 1); u8(p++, 0x78); u8(p++, 30); u8(p++, 1); u8(p++, fdeEnc);
  const off = 0x120;
  u32(off, 13); u32(off + 4, 0x24); u32(off + 8, fdeInitialField); u32(off + 12, 0x20); u8(off + 16, 0);
  u32(0x134, 0); // terminator
  const image = new BinaryImage(bytes, { format: 'elf', arch: 'x86_64', bits: 64, metadata: {} });
  if (hdrSection) image.addSection({ name: '.eh_frame_hdr', address: 0x3000n, size: 0x40n, fileOffset: 0n, fileSize: 0x40n, perms: { read: true } });
  image.addSection({ name: '.text', address: 0x1000n, size: 0x80n, fileOffset: 0x80n, fileSize: 0x80n, perms: { read: true, execute: true } });
  image.addSection({ name: '.eh_frame', type: ehFrameType, address: 0x2000n, size: 0x100n, fileOffset: 0x100n, fileSize: 0x100n, perms: { read: true } });
  return { r: new ByteView(bytes, { littleEndian: true }), image };
}
const seeds = (image) => image.functions.filter((f) => f.source === 'unwind' || f.source === 'eh-frame').map((f) => `0x${f.address.toString(16)}`).join(',');
function hdr(mod, opts, header = { name: '.eh_frame_hdr', addr: 0x3000n, offset: 0n, size: 0x40n }) {
  const { r, image } = fixture(opts);
  try { mod.parseEhFrameHeader(r, header, image, 64, null); } catch (e) { return { throws: e?.constructor?.name }; }
  return { seeds: seeds(image), validated: image.metadata.ehFrameHeader?.validatedEntries ?? null, warn: image.warnings.filter((w) => /rejected|mismatch|match|NOBITS|outside/.test(w)).slice(0, 2).join(" | ") || null };
}
function section(mod, opts) {
  const { r, image } = fixture(opts);
  // elf-core passes raw section headers ({ name, type, addr, offset, size }).
  const sec = { name: '.eh_frame', type: opts.ehFrameType ?? 1, addr: 0x2000n, offset: 0x100n, size: 0x100n };
  try { mod.parseEhFrameSection(r, sec, image, 64, null); } catch (e) { return { throws: e?.constructor?.name }; }
  const m = image.metadata.ehFrameSection; return { seeds: seeds(image), fdes: m?.fdes ?? null, warn: image.warnings.filter((w) => /rejected|NOBITS/.test(w)).slice(0, 2).join(" | ") || null };
}
function matrix(mod) {
  return {
    h1_nobits_header: hdr(mod, {}, { name: '.eh_frame_hdr', type: 8, addr: 0x3000n, offset: 0n, size: 0x40n }),
    ctl_progbits_header: hdr(mod, {}),
    h2_nobits_eh_frame_section_scan: section(mod, { ehFrameType: 8 }),
    ctl_progbits_eh_frame_section_scan: section(mod, {}),
    h3_nobits_eh_frame_domain: hdr(mod, { ehFrameType: 8 }),
    // datarel|sdata4 FDE initial: header address 0x3000 + (-0x1ff0) = 0x1010
    h4_datarel_pt_gnu_eh_frame: hdr(mod, { hdrSection: false, fdeEnc: 0x3b, fdeInitialField: (0x1010n - 0x3000n) & 0xffffffffn }, { name: 'PT_GNU_EH_FRAME', addr: 0x3000n, offset: 0n, size: 0x40n }),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(36), 'base', JSON.stringify(base[k]), 'head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
assert.equal(head.h1_nobits_header.seeds, '');
assert.equal(base.h1_nobits_header.seeds, '0x1010');
assert.equal(head.h2_nobits_eh_frame_section_scan.seeds, '');
assert.equal(base.h2_nobits_eh_frame_section_scan.seeds, '0x1010');
assert.equal(head.h3_nobits_eh_frame_domain.seeds, '');
assert.equal(base.h3_nobits_eh_frame_domain.seeds, '0x1010');
assert.equal(head.h4_datarel_pt_gnu_eh_frame.seeds, '0x1010');
assert.equal(base.h4_datarel_pt_gnu_eh_frame.seeds, '');
for (const k of ['ctl_progbits_header', 'ctl_progbits_eh_frame_section_scan']) assert.deepEqual(base[k], head[k], k);
console.log('PR9993 J3 row 229: NOBITS (3 paths) and header datarel base reproduced against base; controls unchanged');
