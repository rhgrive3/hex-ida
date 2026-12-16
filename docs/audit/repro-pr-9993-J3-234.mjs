// PR #9993 lane J3 replay for ledger row 234 (js/binary/macho-dyld.js, batch 6).
// Crafted malformed Mach-O dyld metadata is fed to the pre-fix B6 base
// (c0c2d426c) and to the live parser.  Every historical hunk is exercised:
//  H1 chained-fixups import ordinal < -3 (format 1 byte 0xfb, format 3 0xfff0)
//  H2/H3 classic BIND_OPCODE_SET_DYLIB_SPECIAL_IMM with imm 0xc (-4)
//  H4 BIND_OPCODE_SET_ADDEND_SLEB outside signed 64-bit
//  H5 BIND_OPCODE_SET_SEGMENT_AND_OFFSET_ULEB / ADD_ADDR_ULEB / DO_BIND_ADD_ADDR_ULEB /
//     DO_BIND_ULEB_TIMES_SKIPPING_ULEB operands above 2^64-1
//  H6 exports-trie REGULAR function seed when image.isInstructionAllowed() rejects
// plus positive controls (ordinal -3 / -1, in-range addend, allowed export).
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE = 'c0c2d426c';
const PATH = 'js/binary/macho-dyld.js';
const { BinaryImage } = await liveModule('js/binary/model.js');
const { ByteView } = await liveModule('js/binary/reader.js');

function imageFor(bytes) {
  const image = new BinaryImage(bytes, { format: 'macho', arch: 'x86_64', bits: 64, imageBase: 0x100000000n });
  image.addSegment({ name: '__TEXT', address: 0x100000000n, size: 0x1000n, fileOffset: 0n, fileSize: 0x1000n, perms: { read: true, execute: true } });
  image.addSection({ name: '__text', segment: '__TEXT', address: 0x100000000n, size: 0x1000n, fileOffset: 0n, fileSize: 0x1000n, perms: { read: true, execute: true } });
  image.libraries = ['libA.dylib'];
  return image;
}

function chained(mod, format, ordinalField) {
  const bytes = new Uint8Array(0x100);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(8, 28, true);
  dv.setUint32(12, 48, true);
  dv.setUint32(16, 1, true);
  dv.setUint32(20, format, true);
  if (format === 1) dv.setUint32(28, (0 << 9) | ordinalField, true);
  else { dv.setUint32(28, ordinalField, true); dv.setUint32(32, 0, true); }
  bytes.set([0x5f, 0x78, 0x00], 48);
  const image = imageFor(bytes);
  mod.parseChainedImports(new ByteView(bytes, { littleEndian: true }), { offset: 0, size: 64 }, image);
  return { imports: image.imports.length, reason: image.metadata.chainedFixups?.importsPartialReason ?? null, ordinal: image.imports[0]?.ordinal ?? null };
}

const uleb = (v) => { let x = BigInt(v); const o = []; do { let b = Number(x & 0x7fn); x >>= 7n; if (x) b |= 0x80; o.push(b); } while (x); return o; };
const sleb = (v) => { let x = BigInt(v); const o = []; for (;;) { const b = Number(x & 0x7fn); x >>= 7n; const done = (x === 0n && !(b & 0x40)) || (x === -1n && (b & 0x40)); o.push(done ? b : b | 0x80); if (done) return o; } };

function classic(mod, ops) {
  const stream = Uint8Array.from([0x11, 0x40, 0x5f, 0x78, 0x00, 0x51, ...ops, 0x00]);
  const bytes = new Uint8Array(0x200);
  bytes.set(stream, 0x100);
  const image = imageFor(bytes);
  const seg = { name: '__DATA', address: 0x100001000n, size: 0x80n, fileOffset: 0x180n, fileSize: 0x80n };
  const status = mod.parseClassicBindings(new ByteView(bytes, { littleEndian: true }), { offset: 0x100, size: stream.length }, image, [seg], 'bind');
  return { complete: status?.complete ?? null, binds: image.imports.length, warn: image.warnings.slice(-1)[0] ?? null, ordinals: image.imports.map((i) => i.ordinal ?? i.libraryOrdinal ?? null).join(',') };
}

function exportSeed(mod, allowed) {
  const edge = [0x5f, 0x66, 0x00];
  const payload = [0x00, ...uleb(0x100)];
  const trie = Uint8Array.from([0x00, 0x01, ...edge, 2 + edge.length + 1, payload.length, ...payload, 0x00]);
  const bytes = new Uint8Array(0x800);
  bytes.set(trie, 0);
  bytes.fill(0x90, 0x100, 0x110);
  const image = imageFor(bytes);
  if (!allowed) image.isInstructionAllowed = () => false;
  mod.parseExportTrie(new ByteView(bytes, { littleEndian: true }), { offset: 0, size: trie.length }, image);
  return { exports: image.exports.length, seeds: image.functions.filter((f) => f.source === 'export').length };
}

const BIG = (1n << 64n) + 5n;
function matrix(mod) {
  return {
    h1_fmt1_m5: chained(mod, 1, 0xfb),
    h1_fmt1_m4: chained(mod, 1, 0xfc),
    h1_fmt3_m5: chained(mod, 3, 0xfffb),
    ctl_fmt1_m3: chained(mod, 1, 0xfd),
    ctl_fmt1_m1: chained(mod, 1, 0xff),
    h2_special_m4: classic(mod, [0x3c, 0x70 | 0, 0x00, 0x90]),
    ctl_special_m2: classic(mod, [0x3e, 0x70 | 0, 0x00, 0x90]),
    h4_addend_hi: classic(mod, [0x60, ...sleb(1n << 64n), 0x70 | 0, 0x00, 0x90]),
    h4_addend_lo: classic(mod, [0x60, ...sleb(-(1n << 63n) - 1n), 0x70 | 0, 0x00, 0x90]),
    ctl_addend_max: classic(mod, [0x60, ...sleb((1n << 63n) - 1n), 0x70 | 0, 0x00, 0x90]),
    h5_setoff: classic(mod, [0x70 | 0, ...uleb(BIG), 0x90]),
    h5_addaddr: classic(mod, [0x70 | 0, 0x00, 0x80, ...uleb(BIG), 0x90]),
    h5_dobindadd: classic(mod, [0x70 | 0, 0x00, 0xa0, ...uleb(BIG), 0x90]),
    h5_skip: classic(mod, [0x70 | 0, 0x00, 0xc0, 0x01, ...uleb(BIG)]),
    ctl_plain: classic(mod, [0x70 | 0, 0x00, 0x90]),
    h6_disallowed: exportSeed(mod, false),
    ctl_allowed: exportSeed(mod, true),
  };
}

const base = await withHistoricalModule(BASE, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const key of Object.keys(head)) console.log(key.padEnd(16), 'base', JSON.stringify(base[key]), 'head', JSON.stringify(head[key]));

for (const k of ['h1_fmt1_m5', 'h1_fmt1_m4', 'h1_fmt3_m5']) {
  assert.equal(head[k].imports, 0, k);
  assert.equal(head[k].reason, 'invalid-dylib-ordinal', k);
}
for (const k of ['ctl_fmt1_m3', 'ctl_fmt1_m1']) assert.equal(head[k].imports, 1, k);
for (const k of ['h2_special_m4', 'h4_addend_hi', 'h4_addend_lo', 'h5_setoff', 'h5_addaddr', 'h5_skip']) {
  assert.equal(head[k].complete, false, k);
  assert.equal(head[k].binds, 0, k);
}
// DO_BIND_ADD_ADDR_ULEB binds at the valid offset first; only the wrapped
// follow-up bind (base: a second import) must be refused.
assert.equal(head.h5_dobindadd.complete, false);
assert.equal(head.h5_dobindadd.binds, 1);
for (const k of ['ctl_special_m2', 'ctl_addend_max', 'ctl_plain']) {
  assert.equal(head[k].complete, true, k);
  assert.equal(head[k].binds, 1, k);
}
assert.equal(head.h6_disallowed.exports, 1);
assert.equal(head.h6_disallowed.seeds, 0);
assert.equal(head.ctl_allowed.seeds, 1);
const baseDiverged = Object.keys(head).filter((k) => JSON.stringify(base[k]) !== JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE, PATH)} headBlob=${blobOf('HEAD', PATH)} diverging=${baseDiverged.join(',')}`);
