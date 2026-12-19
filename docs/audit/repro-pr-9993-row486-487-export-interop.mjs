// PR #9993 replay for ledger rows 486 (batch 8) and 487 (batch 9),
// js/ui/export-interop.js. Each batch's base and source blobs are compared with
// live js/ui/export-interop.js on the behavioural hunks of that batch:
//  S1 sanitizeCFunctionSigStrict without a VA, or with a bigint/number VA,
//     must not throw and must name the fallback sub_<hex>.
//  S2 bigint member offsets beyond 2^53: batch 8 maps them to offset 0. Live
//     never emits a rounded double either, but places such a member at the
//     current layout cursor (rawOff unsafe -> cursor). Contract reconciled:
//     neither emits a ~2^60-byte pad or a rounded offset.
//  S3 batches 8/9 made validateInteropJson (and batch 8 also
//     validateHexDbDeltaBundle) accept in-memory objects carrying raw bigints.
//     Live deliberately keeps the T7-09 JSON-object contract (raw BigInt is
//     unserializable; tests/fe-sweep-r1-track-07.test.mjs:476 and
//     tests/ux-persistence-recovery-interop.test.mjs:192) -> not taken.
//  S4 importHexDbDeltaBundle keeps fingerprint.architecture, updatedAt, resume
//     and projectAnnotations.
//  S5 exportFridaSnippet with an RVA above 2^53 emits ptr("0x..") instead of an
//     imprecise JS number literal.
//  S6 (batch 9) exportCHeader reports overlapping struct members as comments
//     and keeps the struct layout monotonic instead of emitting both fields.
// Usage: node docs/audit/repro-pr-9993-row486-487-export-interop.mjs
import assert from 'node:assert/strict';
import { withHistoricalModule, liveModule, blobOf } from './pr-9993-J3-base-loader.mjs';

const PATH = 'js/ui/export-interop.js';
const REVS = {
  b8base: '7fd4d3082', b8src: 'bdb70d2b81c6', // fix/audit-batch-all-hex-1064-1539
  b9base: 'a9730140e', b9src: 'a38f600c5983', // fix/audit-batch-all-hex-1540-1862
};
const t = (f) => { try { return f(); } catch (e) { return { throws: e?.constructor?.name ?? String(e) }; } };
const j = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? `${x}n` : x)));

function matrix(m) {
  const deltaIn = {
    format: 'hex-delta-session', version: 2,
    fingerprint: { sha256: 'a'.repeat(64), name: 'bin', architecture: 'arm64' },
    updatedAt: 1700000000000, resume: { tab: 'graph' },
    delta: { names: {}, projectAnnotations: [{ id: 'n1', text: 'note' }] },
  };
  const hdr = (members, kind = 'struct') => m.exportCHeader({ structs: [{ name: 'S', kind, size: 16, members }] })
    .split('\n').filter((l) => /^\s{2}\S/.test(l) && !/^\s*(typedef|#)/.test(l)).map((l) => l.trim());
  return {
    s1_no_va: t(() => m.sanitizeCFunctionSigStrict('int (*bad', 'f')),
    s1_bigint_va: t(() => m.sanitizeCFunctionSigStrict('int (*bad', '', 0x1000n)),
    s2_huge_offset: t(() => hdr([{ name: 'a', type: 'uint32_t', offset: 4 }, { name: 'h', type: 'uint32_t', offset: 1n << 60n }]).filter((l) => /\b[ah]\b/.test(l))),
    s3_validate_bigint: t(() => { const r = m.validateInteropJson({ schema: 'hex-interop/v1', functions: [{ va: 0x1000n, name: 'f' }], structs: [{ name: 'S', members: [{ name: 'a', type: 'int', offset: 4n }] }] }); return { valid: r.valid, errors: r.errors.filter((e) => /Unserializable|offset/.test(e)) }; }),
    s3_delta_bigint: t(() => { const r = m.validateHexDbDeltaBundle({ ...deltaIn, delta: { names: { '0x10': 'a' }, extra: 5n } }); return { errors: (r.errors ?? []).filter((e) => /Unserializable/.test(e)) }; }),
    s4_import: t(() => { const r = m.importHexDbDeltaBundle(JSON.stringify(deltaIn)); const s = r.state ?? r.data ?? r; return { arch: s?.fingerprint?.architecture ?? null, updatedAt: s?.updatedAt ?? null, resume: s?.resume ?? null, notes: s?.projectAnnotations?.length ?? null }; }),
    s5_frida_huge: t(() => m.exportFridaSnippet({ va: '0x7fff00000000000', name: 'f' }, { imageBase: '0x0' }).split('\n').find((l) => l.includes('Interceptor.attach'))),
    s6_overlap: t(() => hdr([{ name: 'a', type: 'uint64_t', offset: 0, size: 8 }, { name: 'b', type: 'uint32_t', offset: 4, size: 4 }, { name: 'c', type: 'uint32_t', offset: 8, size: 4 }])),
  };
}

const out = {};
for (const [k, rev] of Object.entries(REVS)) out[k] = j(await withHistoricalModule(rev, PATH, matrix));
out.live = j(matrix(await liveModule(PATH)));
const blobs = Object.fromEntries(Object.entries(REVS).map(([k, r]) => [k, blobOf(r, PATH)]));
console.log(JSON.stringify({ blobs, out }, null, 2));

const L = out.live;
assert.equal(typeof L.s1_no_va, 'string');
assert.match(L.s1_bigint_va, /sub_1000/);
assert.deepEqual(L.s2_huge_offset, ['uint32_t a; /* +0x4 */', 'uint32_t h; /* +0x8 */'], 'S2 unsafe offset placed at cursor');
assert.match(L.s3_validate_bigint.errors[0], /Unserializable payload/, 'S3 T7-09 contract');
assert.match(L.s3_delta_bigint.errors[0], /Unserializable payload/, 'S3 T7-09 contract');
assert.deepEqual(L.s4_import, { arch: 'arm64', updatedAt: 1700000000000, resume: { tab: 'graph' }, notes: 1 });
assert.match(L.s5_frida_huge, /ptr\("0x7fff00000000000"\)/);
assert.deepEqual(L.s6_overlap, out.b9src.s6_overlap, 'S6 overlap layout as batch 9');
console.log('rows 486/487 replay: live retains the batch 8 and batch 9 hunks');
