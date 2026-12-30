/*
 * REG-EVIDENCE-RANK: row #1 of the coin answer was "rank #3" on its evidence
 * tab, which numbered the candidates in the order they were recorded.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPinpointEvidenceStore, recordPinpointEvidence } from '../../js/analysis/pinpoint-evidence-store.js';
import { assemble } from '../../js/patch.js';

const candidates = [0x1000n, 0x2000n, 0x3000n].map((addr) => ({ addr, score:1, reasons:[{ code:'state-key' }] }));

test('the recorded rank is the place in the list on screen', () => {
  const store = createPinpointEvidenceStore({ generation:1 });
  recordPinpointEvidence(store, { query:'coin', epoch:1, candidates, ranks:new Map([['12288', 1], ['4096', 2]]) });
  assert.deepEqual([0x3000n, 0x1000n, 0x2000n].map((addr) => store.get(addr)?.rank), [1, 2, null]);
  recordPinpointEvidence(store, { query:'coin', epoch:1, candidates });
  assert.deepEqual([0x1000n, 0x2000n, 0x3000n].map((addr) => store.get(addr)?.rank), [1, 2, 3], 'without a list, the recorded order');
});

test('swapped letters in an instruction get a suggestion, other unknown words do not', () => {
  assert.match(assemble('mvo w0, #1', 0x1000n).error, /mov の打ち間違い/);
  assert.match(assemble('sbu x0, x0, #1', 0x1000n).error, /sub の打ち間違い/);
  assert.match(assemble('tbl v0.8b, {v1.16b}, v2.8b', 0x1000n).error, /16 進で直接指定/);
});
