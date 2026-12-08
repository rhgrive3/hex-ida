import assert from 'node:assert/strict';
import { validateQualityReport } from './validate-report.mjs';
import { validateReportEnvelope } from './validate-report-core.mjs';
import { CORPUS_MEASUREMENT_VERSION as version } from './measure.mjs';

const sha = 'a'.repeat(40), hash = 'b'.repeat(64);
const manifest = { actualCount: 4, corpusSha256: hash, strataCounts: { A: 2, B: 2, absent: 0 } };
const summary = (n, success, clangPass = success) => ({
  total: n, successCount: success, emptyOutputCount: 0, clangCheckedCount: success,
  clangPassCount: clangPass, successRate: success / n, clangPassRate: success ? Number((clangPass / success).toFixed(6)) : 0,
  totalBytes: success * 4, undeclaredNames: 0, emptyBlocks: 0,
  statusCounts: Object.fromEntries([['0', success], ['4', n-success]].filter(([, k]) => k)),
});
const fixture = () => ({
  schemaVersion: 1, measurementVersion: version, commitSha: sha, corpusSha256: hash,
  totalFunctions: 4, overall: summary(4, 3, 2), byStratum: { A: summary(2, 1, 0), B: summary(2, 2) },
  functionMetrics: {'1': [0,0], '2': [0,0], '3': [0,0]},
});
const validate = value => validateQualityReport(value, manifest, sha);
assert.doesNotThrow(() => validate(fixture()));
{
  const alternate = fixture();
  alternate.functionMetrics['0'] = alternate.functionMetrics['1'];
  delete alternate.functionMetrics['1'];
  assert.doesNotThrow(() => validate(alternate));
}
assert.doesNotThrow(() => validate({
  ...fixture(), overall: summary(4, 0), byStratum: { A: summary(2, 0), B: summary(2, 0) }, functionMetrics: {},
}));
{
  const zeroSuccess = {
    ...fixture(), overall: summary(4, 0),
    byStratum: { A: summary(2, 0), B: summary(2, 0) }, functionMetrics: {},
  };
  zeroSuccess.overall.totalBytes = zeroSuccess.byStratum.A.totalBytes = 4;
  assert.throws(() => validate(zeroSuccess), /invalid counts or rates in overall/);
}
{
  const mixed = {
    ...fixture(), overall: summary(4, 2),
    byStratum: { A: summary(2, 0), B: summary(2, 2) },
    functionMetrics: { '2': [0, 0], '3': [0, 0] },
  };
  assert.doesNotThrow(() => validate(mixed));
  // Move bytes without changing the overall total or any terminal counters.
  mixed.byStratum.A.totalBytes = 4;
  mixed.byStratum.B.totalBytes -= 4;
  assert.throws(() => validate(mixed), /invalid counts or rates in A/);
}
{
  const successfulButEmpty = fixture();
  for (const row of [successfulButEmpty.overall, ...Object.values(successfulButEmpty.byStratum)]) {
    row.totalBytes = 0;
    row.emptyOutputCount = row.successCount;
  }
  assert.doesNotThrow(() => validate(successfulButEmpty));
}
{
  const legacy = {schemaVersion:1,commitSha:sha,corpusSha256:hash,totalFunctions:4,overall:{total:4,statusCounts:{0:1,4:3}}};
  assert.doesNotThrow(() => validateReportEnvelope(legacy,manifest,sha));
  assert.throws(() => validate(legacy), /unexpected measurement version/);
  for (const value of [null, 'c'.repeat(64)]) {
    assert.throws(() => validateReportEnvelope({...legacy,corpusSha256:value},manifest,sha), /corpus hash/);
  }
}
for (const [name, mutate] of [
  ['stale report', r => {r.commitSha = 'c'.repeat(40);}],
  ['null digest', r => {r.corpusSha256 = null;}],
  ['empty overall', r => {r.overall = {};}],
  ['missing stratum', r => {delete r.byStratum.A;}],
  ['missing stratum rate', r => {delete r.byStratum.A.clangPassRate;}],
  ['strata totals disagree', r => {r.byStratum.A.totalBytes += 1;}],
  ['strata terminal codes disagree', r => {r.byStratum.A.statusCounts = {'0':1,'3':1};}],
  ['missing terminal record', r => {r.overall.statusCounts = {'0':3};}],
  ['unmeasured clang', r => {r.overall.clangCheckedCount = 2;}],
  ['missing one paired function', r => {delete r.functionMetrics['3'];}],
  ['out-of-corpus ID', r => {r.functionMetrics['4'] = r.functionMetrics['3']; delete r.functionMetrics['3'];}],
  ['tuple wrong shape', r => {r.functionMetrics['3'].push(0);}],
  ['pair sums disagree', r => {r.functionMetrics['3'][0] = 1;}],
]) {
  const r = fixture();
  mutate(r);
  assert.throws(() => validate(r), /G-RECOMPILE report validation failed/, name);
}
console.log('Quality report validator: complete and intentionally incomplete controls passed.');
