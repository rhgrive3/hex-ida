/*
 * REG-RESULTS-AFTER-EDIT: one patched instruction emptied Results for good.
 * Undoing it, or an edit that is no input of the analysis (a comment, a
 * bookmark), gives the report back; a real edit leaves it readable as a report
 * from before the edit, never as the current one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { installAutoReportIdentityBoundary, reportBeforeEdit } from '../js/analysis/auto-report-identity.js';
import { investigationServiceFor } from '../js/analysis/investigation-service.js';
import { createProductSurfaceQueries } from '../js/analysis/query/product-surface.js';
import { createAnalysisSnapshot } from '../js/analysis/query/snapshot.js';

const BINARY = 'bin_sha256_' + 'a'.repeat(64);
const PATCH = { offset:4n, after:[0x1f, 0x20, 0x03, 0xd5] };

async function analysed() {
  const state = { sliceIndex:0, architecture:'arm64', fileInfo:{ name:'game' } };
  const app = {
    names:[], patchList:[], snapshotId:'snap-1',
    backend:{ gen:1, binaryId:BINARY },
    store:{ get:(key) => state[key], state },
    symbols:{ gen:3, functionCount:20, functionTopologyRevision:0, addrs:{ length:9 } },
    program:{ completeness:{ complete:true } },
    stringIndex:Object.assign([{ text:'score' }], { complete:true }),
    notes:{ nameEntries:() => app.names },
    patches:{ list:() => app.patchList },
    analysisQueries:{ snapshot:async () => ({ snapshotId:app.snapshotId }) },
  };
  installAutoReportIdentityBoundary(app);
  await app.analysisQueries.snapshot();
  app.autoReport = {
    key:'text', snapshotId:'snap-1',
    report:{ goals:[{ id:'score', claimId:'score', title:'Score', address:0x1000n, verdict:'likely' }], notes:[], stats:{}, wasmAnalysis:{ marker:1 } },
  };
  return app;
}

async function change(app, snapshotId, edit = () => {}) {
  edit();
  app.snapshotId = snapshotId;
  await app.analysisQueries.snapshot();
}

test('a change that is no input of the analysis keeps the report current', async () => {
  const app = await analysed();
  const first = app.autoReport.report;
  await change(app, 'snap-2');
  assert.equal(app.autoReport.snapshotId, 'snap-2');
  assert.equal(app.autoReport.fromStorage, undefined, 'it was made in this page, so its classes are there');
  assert.equal(app.autoReport.report.wasmAnalysis.marker, 1);
  assert.equal(app.autoReport.report.originSnapshotId, 'snap-1');
  assert.notEqual(app.autoReport.report, first, 'claims are bound to one report object per snapshot');
  assert.equal(reportBeforeEdit(app), null);
});

test('a patch or a rename retires the report, and undoing it brings the report back', async () => {
  for (const [edit, undo] of [
    [(app) => { app.patchList = [PATCH]; }, (app) => { app.patchList = []; }],
    [(app) => { app.names = [{ addr:0x1000n, name:'addScore' }]; }, (app) => { app.names = []; }],
  ]) {
    const app = await analysed();
    await change(app, 'snap-2', () => edit(app));
    assert.equal(app.autoReport, null);
    assert.equal(reportBeforeEdit(app).goals[0].title, 'Score');
    await change(app, 'snap-3', () => undo(app));
    assert.equal(app.autoReport.snapshotId, 'snap-3');
    assert.equal(app.autoReport.report.goals[0].title, 'Score');
    assert.equal(reportBeforeEdit(app), null);
  }
});

test('a report from before the edit belongs to the open file and slice only', async () => {
  for (const move of [(app) => { app.backend.gen = 2; }, (app) => { app.store.state.sliceIndex = 1; }, (app) => { app.backend.binaryId = 'bin_sha256_' + 'b'.repeat(64); }]) {
    const app = await analysed();
    await change(app, 'snap-2', () => { app.patchList = [PATCH]; });
    move(app);
    assert.equal(reportBeforeEdit(app), null);
    await change(app, 'snap-3', () => { app.patchList = []; });
    assert.equal(app.autoReport, null);
  }
});

test('a report computed for an older snapshot is not proved by the present content', async () => {
  const app = await analysed();
  await change(app, 'snap-2', () => { app.patchList = [PATCH]; });
  app.autoReport = { key:'text', snapshotId:'snap-1', report:{ goals:[{ id:'late' }], notes:[] } };
  assert.equal(app.autoReport, null);
  await change(app, 'snap-3');
  assert.equal(app.autoReport, null);
});

test('claims from before an edit are given only on request, and never as complete', async () => {
  const app = await analysed();
  await change(app, 'snap-2', () => { app.patchList = [PATCH]; });
  const snapshot = createAnalysisSnapshot({ binaryId:'binary-edit', analysisEpoch:7 });
  app.analysisQueries = { snapshot:async () => snapshot };
  const queries = createProductSurfaceQueries(app);
  const claims = (query) => queries.claims(snapshot, query, { offset:0, limit:10 });
  const plain = await claims({});
  assert.deepEqual([plain.value.length, plain.status.hasReport, plain.status.beforeEdit], [0, false, undefined]);
  const earlier = await claims({ beforeEdit:true });
  assert.deepEqual([earlier.value.length, earlier.completeness, earlier.status.hasReport, earlier.status.beforeEdit], [1, 'partial', false, true]);
  assert.equal(earlier.value[0].originSnapshotId, 'snap-1');
  assert.equal((await claims({ beforeEdit:true, claimId:'other' })).value.length, 0);
  assert.equal((await claims({ beforeEdit:true, verdict:['likely'] })).value.length, 1);
  const confirmed = await claims({ beforeEdit:true, verdict:['confirmed'] });
  assert.deepEqual([confirmed.value.length, confirmed.page.total], [0, 0]);
});

test('REG-METADATA-PATCH: a new analysis binds the class models read after the patch', async () => {
  const state = { sliceIndex:0, fileInfo:{ name:'game' }, regions:[{ id:'text', exec:true, size:4n }] };
  let reads = 0;
  const app = {
    backend:{ gen:1 }, store:{ get:(key) => state[key] }, patches:{ version:0 }, symbols:{ gen:1 },
    ensureSwift:async () => { app.fields = { read:++reads }; app.swiftModel = {}; return app.swiftModel; },
  };
  const service = investigationServiceFor(app);
  assert.equal((await service.ensureMetadata()).fields.read, 1);
  assert.equal((await service.ensureMetadata()).fields.read, 1, 'kept while nothing was edited');
  app.patches.version = 1;
  assert.equal((await service.ensureMetadata()).fields, app.fields);
  assert.equal(reads, 2);
  assert.equal([...service.shared.keys()].filter((key) => key.startsWith('metadata:')).length, 1);
});
