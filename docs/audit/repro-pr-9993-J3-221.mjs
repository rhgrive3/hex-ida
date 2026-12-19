// PR #9993 lane J3 replay for ledger row 221 (js/binary/dyld-runtime.js, batch 8).
// B8 base 7fd4d3082 vs live mapDyldRuntimeAddress on crafted slide-aware images.
//  H1 lookup = unslid + imageSlide must not exceed 2^64-1 (malformed segment
//     spanning the top of the address space).
//  H2 null rebase target (targetAddress 0) stays 0 when re-sliding, and is never
//     matched as a 'target' role for runtime address 0.
//  H3 re-slid runtime rebase addresses outside [0, 2^64-1]: the historical patch
//     returned rebase:null; current main (deliberate since 07412c69f, kept in
//     #9987) throws RangeError, which js/ui/dyld-runtime-worker.js converts into
//     an { ok:false } reply.  Either way no wrapped/negative address is published.
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const BASE_COMMIT = '7fd4d3082';
const PATH = 'js/binary/dyld-runtime.js';
const MAX = (1n << 64n) - 1n;

function image({ slide = 0n, segments, rebases = [] }) {
  return { format: 'dyld-shared-cache', segments, metadata: { dyldSharedCache: { slide, mappingWithSlide: [{ slideInfo: { rebases } }] } } };
}
function call(mod, img, address, slide) {
  try {
    const r = mod.mapDyldRuntimeAddress(img, address, slide);
    return { mapped: r.mapped, rebase: r.rebase ? { role: r.rebase.role, s: String(r.rebase.runtimeStorageAddress), t: String(r.rebase.runtimeTargetAddress) } : null };
  } catch (e) { return { throws: e?.constructor?.name }; }
}
function matrix(mod) {
  const seg = { name: '__DATA', address: 0x180000000n, size: 0x1000n, fileOffset: 0x1000n };
  return {
    h1_lookup_overflow: call(mod, image({ slide: 0x100n, segments: [{ name: 'X', address: MAX - 0xffn, size: 0x200n, fileOffset: 0n }] }), MAX - 0x10n, 0n),
    h2_null_target_storage: call(mod, image({ slide: 0x10n, segments: [seg], rebases: [{ storageAddress: 0x180000000n, targetAddress: 0n, runtimeStorageAddress: 0x180000010n, runtimeTargetAddress: 0n }] }), 0x180000020n, 0x20n),
    h2_null_target_role: call(mod, image({ slide: 0n, segments: [{ name: 'Z', address: 0n, size: 0x100n, fileOffset: 0n }], rebases: [{ storageAddress: 0x40n, targetAddress: 0n, runtimeStorageAddress: 0x40n, runtimeTargetAddress: 0n }] }), 0n, 0n),
    h3_negative_shift: call(mod, image({ slide: 0x100n, segments: [{ name: 'L', address: 0n, size: 0x1000n, fileOffset: 0n }], rebases: [{ storageAddress: 0x400n, targetAddress: 0x10n, runtimeStorageAddress: 0x500n, runtimeTargetAddress: 0x50n }] }), 0x400n, 0n),
    ctl_plain: call(mod, image({ slide: 0x10n, segments: [seg], rebases: [{ storageAddress: 0x180000000n, targetAddress: 0x180000100n, runtimeStorageAddress: 0x180000010n, runtimeTargetAddress: 0x180000110n }] }), 0x180000020n, 0x20n),
  };
}
const base = await withHistoricalModule(BASE_COMMIT, PATH, (mod) => matrix(mod));
const head = matrix(await liveModule(PATH));
for (const k of Object.keys(head)) console.log(k.padEnd(24), 'base', JSON.stringify(base[k]), 'head', JSON.stringify(head[k]));
assert.deepEqual(head.h1_lookup_overflow, { mapped: false, rebase: null });
assert.equal(head.h2_null_target_storage.rebase.t, '0');
assert.equal(head.h2_null_target_role.rebase, null);
assert.deepEqual(head.h3_negative_shift, { throws: 'RangeError' });
assert.deepEqual(base.ctl_plain, head.ctl_plain);
assert.deepEqual(head.ctl_plain.rebase, { role: 'storage', s: String(0x180000020n), t: String(0x180000120n) });
console.log(`baseBlob=${blobOf(BASE_COMMIT, PATH)} headBlob=${blobOf('HEAD', PATH)}`);
