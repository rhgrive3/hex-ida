import assert from 'node:assert/strict';
import test from 'node:test';

import { AnalysisQueryAPI, AnalysisSnapshotStaleError } from '../js/analysis/query/index.js';

function createAdvancingEpochAdapter({ advanceOnCalls = [] } = {}) {
  let epoch = 1;
  let xrefsCalls = 0;
  const advanceSet = new Set(advanceOnCalls);

  return {
    get calls() { return xrefsCalls; },
    get epoch() { return epoch; },
    async currentIdentity() {
      return {
        binaryId: 'bin-synthetic-l3',
        projectRevision: 0,
        analysisEpoch: epoch,
        artifactVersions: { symbols: epoch },
      };
    },
    async xrefs(snapshot, entityId, page) {
      xrefsCalls += 1;
      if (advanceSet.has(xrefsCalls)) {
        epoch += 1;
      }
      return {
        value: [{ site: 0x2000n, caller: 0x1000n, kind: 'call' }],
        status: { completeness: 'complete' },
        page: { offset: page?.offset ?? 0, limit: page?.limit ?? 400, returned: 1, total: 1, next: null },
      };
    },
    async callers() {
      epoch += 1;
      return {
        value: [],
        status: { completeness: 'complete' },
        page: { offset: 0, limit: 100, returned: 0, total: 0, next: null },
      };
    },
  };
}

test('api.xrefs automatically retries with a fresh snapshot when analysisEpoch advances mid-query (up to 3 retries)', async () => {
  const adapter = createAdvancingEpochAdapter({ advanceOnCalls: [1, 2] });
  const api = new AnalysisQueryAPI(adapter);
  const initialSnapshot = await api.snapshot();
  assert.equal(initialSnapshot.analysisEpoch, 1);

  const result = await api.xrefs(initialSnapshot, 0x3000n, { offset: 0, limit: 400 });
  assert.equal(adapter.calls, 3);
  assert.equal(result.analysisEpoch, 3);
  assert.equal(result.completeness, 'complete');
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0].site, 0x2000n);
});

test('api.xrefs throws AnalysisSnapshotStaleError when staleness persists beyond 3 retries', async () => {
  const adapter = createAdvancingEpochAdapter({ advanceOnCalls: [1, 2, 3, 4] });
  const api = new AnalysisQueryAPI(adapter);
  const initialSnapshot = await api.snapshot();

  await assert.rejects(
    () => api.xrefs(initialSnapshot, 0x3000n, { offset: 0, limit: 400 }),
    (err) => err instanceof AnalysisSnapshotStaleError || err?.name === 'AnalysisSnapshotStaleError',
  );
  assert.equal(adapter.calls, 4);
});

test('other queries (callers) still fail immediately on stale snapshot without retrying', async () => {
  const adapter = createAdvancingEpochAdapter();
  const api = new AnalysisQueryAPI(adapter);
  const initialSnapshot = await api.snapshot();

  await assert.rejects(
    () => api.callers(initialSnapshot, 0x1000n, { offset: 0, limit: 50 }),
    (err) => err instanceof AnalysisSnapshotStaleError || err?.name === 'AnalysisSnapshotStaleError',
  );
});
