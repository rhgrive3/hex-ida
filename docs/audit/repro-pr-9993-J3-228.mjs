// PR #9993 lane J3 replay for ledger row 228 (js/binary/elf-unwind.js, batch 4).
// Pre-fix B4 base fd1781379 vs live parser on crafted .eh_frame_hdr inputs:
//  H1 executableAt(): a covering non-executable *section* is authoritative; the
//     executable PT_LOAD segment beneath it must not make an FDE range executable.
//     Failing input: FDE initial 0x1090 inside non-exec `.rodata` [0x1080,0x1100)
//     of an executable segment.  Expected: no unwind function seed.
//  H2 parseEhFrameHeader(): a section with missing or negative file offset is
//     ignored instead of throwing / reading before the file.
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = 'fd1781379';
const PATH = 'js/binary/elf-unwind.js';
const { ByteView } = await liveModule('js/binary/reader.js');
const { BinaryImage } = await liveModule('js/binary/model.js');

function fixture({ initial = 0x1010n, rodata = false, segment = false } = {}) {
  const bytes = new Uint8Array(0x300);
  const view = new DataView(bytes.buffer);
  const u8 = (o, x) => view.setUint8(o, x);
  const u32 = (o, x) => view.setUint32(o, Number(BigInt(x) & 0xffffffffn), true);
  let p = 0;
  u8(p++, 1); u8(p++, 0x03); u8(p++, 0x03); u8(p++, 0x03);
  u32(p, 0x2000n); p += 4; u32(p, 1); p += 4; u32(p, initial); p += 4; u32(p, 0x2020n); p += 4;
  p = 0x100;
  u32(p, 13); p += 4; u32(p, 0); p += 4;
  u8(p++, 1); u8(p++, 0x7a); u8(p++, 0x52); u8(p++, 0); u8(p++, 1); u8(p++, 0x78); u8(p++, 30); u8(p++, 1); u8(p++, 0x03);
  const off = 0x120;
  u32(off, 13); u32(off + 4, 0x24); u32(off + 8, initial); u32(off + 12, 0x20); u8(off + 16, 0);
  const image = new BinaryImage(bytes, { format: 'elf', arch: 'x86_64', bits: 64, metadata: {} });
  if (segment) image.addSegment({ name: 'LOAD', address: 0x1000n, size: 0x200n, fileOffset: 0x80n, fileSize: 0x200n, perms: { read: true, execute: true } });
  image.addSection({ name: '.eh_frame_hdr', address: 0x3000n, size: 0x40n, fileOffset: 0n, fileSize: 0x40n, perms: { read: true } });
  image.addSection({ name: '.text', address: 0x1000n, size: 0x80n, fileOffset: 0x80n, fileSize: 0x80n, perms: { read: true, execute: true } });
  if (rodata) image.addSection({ name: '.rodata', address: 0x1080n, size: 0x80n, fileOffset: 0x100n, fileSize: 0x80n, perms: { read: true } });
  image.addSection({ name: '.eh_frame', address: 0x2000n, size: 0x100n, fileOffset: 0x100n, fileSize: 0x100n, perms: { read: true } });
  return { r: new ByteView(bytes, { littleEndian: true }), image };
}

function run(mod, opts, header = { name: '.eh_frame_hdr', addr: 0x3000n, offset: 0n, size: 0x40n }) {
  const { r, image } = fixture(opts);
  let error = null;
  try { mod.parseEhFrameHeader(r, header, image, 64, null); } catch (e) { error = e?.constructor?.name ?? 'Error'; }
  return { error, seeds: image.functions.filter((f) => f.source === 'unwind').map((f) => `0x${f.address.toString(16)}`).join(',') };
}

function matrix(mod) {
  return {
    h1_rodata_in_exec_segment: run(mod, { initial: 0x1090n, rodata: true, segment: true }),
    ctl_text_in_exec_segment: run(mod, { initial: 0x1010n, rodata: true, segment: true }),
    ctl_text_no_segment: run(mod, { initial: 0x1010n }),
    h2_offset_null: run(mod, {}, { name: '.eh_frame_hdr', addr: 0x3000n, offset: null, size: 0x40n }),
    h2_offset_negative: run(mod, {}, { name: '.eh_frame_hdr', addr: 0x3000n, offset: -1n, size: 0x40n }),
  };
}

const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(28), 'base', JSON.stringify(base[k]), 'head', JSON.stringify(head[k]));
assert.deepEqual(head.h1_rodata_in_exec_segment, { error: null, seeds: '' });
assert.deepEqual(head.ctl_text_in_exec_segment, { error: null, seeds: '0x1010' });
assert.deepEqual(head.ctl_text_no_segment, { error: null, seeds: '0x1010' });
assert.deepEqual(head.h2_offset_null, { error: null, seeds: '' });
assert.deepEqual(head.h2_offset_negative, { error: null, seeds: '' });
for (const k of ['ctl_text_in_exec_segment', 'ctl_text_no_segment']) assert.deepEqual(base[k], head[k], k);
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
