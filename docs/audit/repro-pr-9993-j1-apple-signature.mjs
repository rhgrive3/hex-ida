// PR #9993 lane J1 replay: ledger row 210 (B8) for js/apple/knowledge.js.
//
// B8 made parseAppleCodeSignature reject a SuperBlob index that repeats a slot
// type, and stop calling a signature "structurally-valid" when it contains a
// blob whose magic is not a known CSMAGIC_* value. Executes the live module
// next to the exact B8 base and source blobs.
//
// Usage: node docs/audit/repro-pr-9993-j1-apple-signature.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/apple/knowledge.js';
const be = (v, o, x) => v.setUint32(o, x >>> 0, false);
function codeDirectory() {
  const b = new Uint8Array(48 + 32);
  const v = new DataView(b.buffer);
  be(v, 0, 0xfade0c02); be(v, 4, b.length); be(v, 8, 0x20001); be(v, 12, 0);
  be(v, 16, 48); be(v, 20, 44); be(v, 24, 0); be(v, 28, 1); be(v, 32, 0x30);
  v.setUint8(36, 32); v.setUint8(37, 2); v.setUint8(38, 0); v.setUint8(39, 12); be(v, 40, 0);
  b.set([0x61, 0x70, 0x70, 0], 44);
  return b;
}
const blob = (magic, extra = 4) => { const b = new Uint8Array(8 + extra); const v = new DataView(b.buffer); be(v, 0, magic); be(v, 4, b.length); return b; };
function superBlob(entries) {
  const indexEnd = 12 + entries.length * 8;
  const total = indexEnd + entries.reduce((n, [, b]) => n + b.length, 0);
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  be(v, 0, 0xfade0cc0); be(v, 4, total); be(v, 8, entries.length);
  let at = indexEnd;
  entries.forEach(([type, b], i) => { be(v, 12 + i * 8, type); be(v, 16 + i * 8, at); out.set(b, at); at += b.length; });
  return out;
}
const cases = {
  'valid-cd-only': [superBlob([[0, codeDirectory()]]), (r) => r.status === 'structurally-valid'],
  'valid-cd-requirements': [superBlob([[0, codeDirectory()], [2, blob(0xfade0c01)]]), (r) => r.status === 'structurally-valid'],
  'valid-cd-entitlements': [superBlob([[0, codeDirectory()], [5, blob(0xfade7171)], [0x10000, blob(0xfade0b01)]]), (r) => r.status === 'structurally-valid'],
  'duplicate-slot-type': [superBlob([[0, codeDirectory()], [2, blob(0xfade0c01)], [2, blob(0xfade0c01)]]),
    (r) => r.status === 'malformed' && r.reasons?.includes('blob-type-duplicate')],
  'duplicate-cd-type': [superBlob([[0, codeDirectory()], [0, codeDirectory()]]),
    (r) => r.status === 'malformed' && r.reasons?.includes('blob-type-duplicate')],
  'unknown-blob-magic': [superBlob([[0, codeDirectory()], [2, blob(0xdeadbeef)]]),
    (r) => r.status === 'unsupported' && r.complete === false && r.reasons?.includes('unsupported-blob-magic')],
};
const run = (m) => Object.entries(cases).map(([n, [bytes, ok]]) => {
  try { const r = m.parseAppleCodeSignature(bytes); return [n, ok(r) === true, r.status, r.reasons]; } catch (e) { return [n, false, String(e)]; }
});
const live = run(await loadLive(PATH));
const base = run(await loadHistorical(BATCH[8].base, PATH));
const original = run(await loadHistorical(BATCH[8].source, PATH));
const pass = (rs) => rs.filter(([, ok]) => ok).length;
console.log(JSON.stringify({
  path: PATH, liveBlob: liveBlob(PATH), baseBlob: gitBlob(BATCH[8].base, PATH), originalBlob: gitBlob(BATCH[8].source, PATH),
  cases: live.length, live: pass(live), base: pass(base), original: pass(original),
  liveFailures: live.filter(([, ok]) => !ok), baseFailures: base.filter(([, ok]) => !ok),
}, null, 1));
assert.equal(pass(live), live.length);
assert.ok(pass(base) < base.length);
