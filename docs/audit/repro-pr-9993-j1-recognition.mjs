// PR #9993 lane J1 replay: ledger row 347 (B8) for js/knowledge/phase12-recognition.js.
//
// B8 resolved the recognition source entity once with a typed normalizer
// (bigint/finite number/trimmed string, skipping empty and non-finite values)
// instead of truthiness chains. Executes recognizeWithKnowledgeDB of the live
// module and of the exact B8 base/source blobs with an in-memory database.
//
// Usage: node docs/audit/repro-pr-9993-j1-recognition.mjs
import assert from 'node:assert/strict';
import { BATCH, gitBlob, liveBlob, loadHistorical, loadLive } from './repro-pr-9993-j1-lib.mjs';

const PATH = 'js/knowledge/phase12-recognition.js';
const db = { findMatches: async () => [{ record: { id: 'pkg:one' }, identity: 'exact', confidence: 0.9, reasons: ['bytes'] }] };
const cases = [
  ['entity-zero-number', { sourceEntityId: 0, address: '0x10' }, '0'],
  ['bigint-address', { address: 0x1000n }, '4096'],
  ['whitespace-source-falls-through', { sourceEntityId: '   ', entityId: 'e1' }, 'e1'],
  ['non-finite-skipped', { sourceEntityId: Infinity, entityId: 'e2' }, 'e2'],
  ['nan-skipped', { entityId: NaN, address: 'a3' }, 'a3'],
  ['trimmed-string', { sourceEntityId: '  f1  ' }, 'f1'],
  ['plain-string-control', { sourceEntityId: 'fn:main' }, 'fn:main'],
  ['missing-control', {}, 'unknown-entity'],
];
async function run(m) {
  const out = [];
  for (const [name, input, want] of cases) {
    try {
      const r = await m.recognizeWithKnowledgeDB({ db, input });
      out.push([name, r.sourceEntityId === want && r.candidates.every((c) => c.sourceEntityId === want), r.sourceEntityId]);
    } catch (e) { out.push([name, false, String(e.message)]); }
  }
  return out;
}
const live = await run(await loadLive(PATH));
const base = await run(await loadHistorical(BATCH[8].base, PATH));
const original = await run(await loadHistorical(BATCH[8].source, PATH));
const pass = (rs) => rs.filter(([, ok]) => ok).length;
console.log(JSON.stringify({
  path: PATH, liveBlob: liveBlob(PATH), baseBlob: gitBlob(BATCH[8].base, PATH), originalBlob: gitBlob(BATCH[8].source, PATH),
  cases: live.length, live: pass(live), base: pass(base), original: pass(original),
  liveFailures: live.filter(([, ok]) => !ok), baseFailures: base.filter(([, ok]) => !ok),
}, null, 1));
assert.equal(pass(live), live.length);
assert.ok(pass(base) < base.length);
