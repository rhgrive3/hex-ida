// PR #9993 lane J1 replay: ledger row 135 (B8) for js/analysis/signature/hexsig-hub-loader.js.
//
// Executes gunzipWithLimit of the live module and the exact B8 base/source
// blobs. B8 intent: reject <2-byte input, stream with final=false then flush so
// multi-member gzip decodes completely, keep zip-bomb limits. The B8 flush
// alone accepted cut streams (half a member decoded to a partial result), so
// the live repair also verifies every member's CRC32/ISIZE trailer.
//
// Usage: node docs/audit/repro-pr-9993-j1-hub-gunzip.mjs
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/analysis/signature/hexsig-hub-loader.js';
const a = Uint8Array.from({ length: 30000 }, (_, i) => (i * 2654435761) >>> 24);
const b = new TextEncoder().encode('hello'.repeat(5000));
const big = gzipSync(a);
const cases = {
  'one-byte-non-gzip-rejected': [new Uint8Array([0x41]), (r) => r.error],
  'one-byte-1f-rejected': [new Uint8Array([0x1f]), (r) => r.error],
  'multi-member-complete': [new Uint8Array([...gzipSync(a.subarray(0, 100)), ...gzipSync(b)]), (r) => r.out?.length === 25100],
  'single-member-complete': [big, (r) => r.out?.length === 30000],
  'short-gzip-rejected': [gzipSync(new Uint8Array(0)).subarray(0, 10), (r) => r.error],
  'half-cut-rejected': [big.subarray(0, big.length >> 1), (r) => r.error],
  'trailer-cut-rejected': [big.subarray(0, big.length - 8), (r) => r.error],
  'crc-corrupt-rejected': [(() => { const c = Uint8Array.from(big); c[c.length - 6] ^= 1; return c; })(), (r) => r.error],
  'three-members-complete': [new Uint8Array([...gzipSync(b.subarray(0, 7)), ...gzipSync(a), ...gzipSync(b)]), (r) => r.out?.length === 7 + 30000 + 25000],
  'second-member-cut-rejected': [(() => { const m2 = gzipSync(a); return new Uint8Array([...gzipSync(b), ...m2.subarray(0, m2.length - 3)]); })(), (r) => r.error],
  'plain-passthrough': [b.subarray(0, 100), (r) => r.out?.length === 100],
  'bomb-limited': [gzipSync(new Uint8Array(300000)), (r) => r.error?.name === 'RangeError'],
};
const run = (m) => Object.entries(cases).map(([n, [input, ok]]) => {
  let r; try { r = { out: m.gunzipWithLimit(input, 200000) }; } catch (error) { r = { error }; }
  return [n, Boolean(ok(r))];
});
const pass = (rs) => rs.filter(([, ok]) => ok).length;
const liveMod = await loadLive(PATH);
const baseMod = await loadHistorical(BATCH[8].base, PATH);
const originalMod = await loadHistorical(BATCH[8].source, PATH);
const live = run(liveMod);
const base = run(baseMod);
const original = run(originalMod);
console.log(JSON.stringify({
  path: PATH, liveBlob: liveBlob(PATH), baseBlob: gitBlob(BATCH[8].base, PATH), originalBlob: gitBlob(BATCH[8].source, PATH),
  cases: live.length, live: pass(live), base: pass(base), original: pass(original),
  liveFailures: live.filter(([, ok]) => !ok).map(([n]) => n), baseFailures: base.filter(([, ok]) => !ok).map(([n]) => n),
  originalFailures: original.filter(([, ok]) => !ok).map(([n]) => n),
}, null, 1));
assert.equal(pass(live), live.length);
assert.ok(pass(base) < base.length);
