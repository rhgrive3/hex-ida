// PR #9993 lane J3 replay for ledger row 225 (js/binary/elf-extended.js, batch 8).
// B8 base 7fd4d3082 vs live decoders on crafted malformed tables:
//  H1 DT_RELR: an address entry at the top of the address space is a valid final
//     relocation; only a following bitmap (which needs base = entry + word) is
//     out of range.  Pre-fix base marked the lone top entry partial.
//  H2 Android APS2 RELA: accumulated r_addend must stay inside the signed ELF
//     width (ELF32: 0x80000000 is invalid; ELF64: two i64 max deltas overflow).
//  H3 DT_VERNEED: vn_aux < 16 with vn_cnt > 0 aliases the Verneed header.
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/elf-extended.js';
const { BinaryImage } = await liveModule('js/binary/model.js');
const { ByteView } = await liveModule('js/binary/reader.js');
const VA = 0x10000n;

function img(bytes, bits) {
  const image = new BinaryImage(bytes, { format: 'elf', arch: bits === 64 ? 'x86_64' : 'x86', bits, metadata: {} });
  image.addSegment({ name: 'LOAD', type: 1, address: VA, size: BigInt(bytes.length), fileOffset: 0n, fileSize: BigInt(bytes.length), perms: { read: true, write: true } });
  return image;
}
const sleb = (v) => { let x = BigInt(v); const o = []; for (;;) { const b = Number(x & 0x7fn); x >>= 7n; const done = (x === 0n && !(b & 0x40)) || (x === -1n && (b & 0x40)); o.push(done ? b : b | 0x80); if (done) return o; } };
const summary = (image, out) => ({ relocs: out.length, partial: image.metadata.programDynamicPartial === true, diag: (image.metadata.programDynamicDiagnostics || []).join(' | ') || null });

function relr(mod, bits, words) {
  const w = bits / 8;
  const bytes = new Uint8Array(0x100);
  const dv = new DataView(bytes.buffer);
  words.forEach((x, i) => (w === 8 ? dv.setBigUint64(i * 8, x, true) : dv.setUint32(i * 4, Number(x), true)));
  const image = img(bytes, bits);
  const tags = new Map([[36n, [VA]], [35n, [BigInt(words.length * w)]], [37n, [BigInt(w)]]]);
  return summary(image, mod.collectRelrRelocations(new ByteView(bytes, { littleEndian: true }), tags, image, bits));
}
function aps2(mod, bits, addends) {
  const body = [0x41, 0x50, 0x53, 0x32, ...sleb(addends.length), ...sleb(0x10100), ...sleb(addends.length), ...sleb(8 | 2 | 1), ...sleb(bits === 64 ? 8 : 4), ...sleb(bits === 64 ? 8 : 8)];
  for (const a of addends) body.push(...sleb(a));
  const bytes = new Uint8Array(0x100);
  bytes.set(body, 0);
  const image = img(bytes, bits);
  const tags = new Map([[0x60000011n, [VA]], [0x60000012n, [BigInt(body.length)]]]);
  return summary(image, mod.collectAndroidPackedRelocations(new ByteView(bytes, { littleEndian: true }), tags, image, bits));
}
function verneed(mod, aux) {
  const bytes = new Uint8Array(0x100);
  const dv = new DataView(bytes.buffer);
  dv.setUint16(0x40, 1, true); dv.setUint16(0x42, 1, true); dv.setUint32(0x44, 1, true); dv.setUint32(0x48, aux, true); dv.setUint32(0x4c, 0, true);
  if (aux >= 16) { dv.setUint32(0x40 + aux, 0, true); dv.setUint16(0x40 + aux + 6, 2, true); dv.setUint32(0x40 + aux + 8, 5, true); dv.setUint32(0x40 + aux + 12, 0, true); }
  dv.setUint16(0x80, 0, true); dv.setUint16(0x82, 2, true);
  const image = img(bytes, 64);
  const tags = new Map([[0x6ffffff0n, [VA + 0x80n]], [0x6ffffffen, [VA + 0x40n]], [0x6fffffffn, [1n]]]);
  const strings = ['', 'libc.so.6', '', '', '', 'GLIBC_2.2.5'];
  const out = mod.parseDynamicSymbolVersions(new ByteView(bytes, { littleEndian: true }), tags, image, 2, (off) => strings[Number(off)] ?? `str@${off}`);
  return { versions: out.size, partial: image.metadata.programDynamicPartial === true, diag: (image.metadata.programDynamicDiagnostics || []).join(' | ') || null };
}

const TOP64 = 0xfffffffffffffff8n, TOP32 = 0xfffffffcn;
function matrix(mod) {
  return {
    h1_relr64_top_only: relr(mod, 64, [TOP64]),
    h1_relr64_top_then_bitmap: relr(mod, 64, [TOP64, 3n]),
    h1_relr32_top_only: relr(mod, 32, [TOP32]),
    ctl_relr64_plain: relr(mod, 64, [VA + 0x10n, 0x7n]),
    h2_aps2_32_addend_over: aps2(mod, 32, [0x80000000n]),
    h2_aps2_64_addend_sum_over: aps2(mod, 64, [(1n << 63n) - 1n, 1n]),
    ctl_aps2_32_addend_max: aps2(mod, 32, [0x7fffffffn]),
    h3_verneed_aux8: verneed(mod, 8),
    ctl_verneed_aux16: verneed(mod, 16),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(28), '\n  base', JSON.stringify(base[k]), '\n  head', JSON.stringify(head[k]));
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
assert.deepEqual(head.h1_relr64_top_only, { relocs: 1, partial: false, diag: null });
assert.deepEqual(head.h1_relr32_top_only, { relocs: 1, partial: false, diag: null });
assert.equal(head.h1_relr64_top_then_bitmap.partial, true);
assert.equal(head.h2_aps2_32_addend_over.relocs, 0);
assert.match(head.h2_aps2_32_addend_over.diag, /addend exceeds signed ELF width/);
assert.equal(head.h2_aps2_64_addend_sum_over.relocs, 1);
assert.match(head.h2_aps2_64_addend_sum_over.diag, /addend exceeds signed ELF width/);
assert.match(head.h3_verneed_aux8.diag, /aliasing header/);
for (const k of Object.keys(head).filter((key) => key.startsWith('ctl_'))) assert.deepEqual(base[k], head[k], k);
console.log('PR9993 J3 row 225: all historical hunks reproduced against base; controls unchanged');
