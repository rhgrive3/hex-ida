import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CORPUS_MEASUREMENT_VERSION } from './measure.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const rate = (part, total) => total === 0 ? 0 : Number((part / total).toFixed(6));
const integerKey = /^(0|[1-9][0-9]*)$/;
const additive = [
  'total', 'successCount', 'emptyOutputCount', 'clangCheckedCount', 'clangPassCount',
  'totalBytes', 'undeclaredNames', 'emptyBlocks',
];

export function validateQualityReport(report, manifest, expectedSha) {
  const fail = detail => { throw new Error('G-RECOMPILE report validation failed: ' + detail); };
  if (!record(manifest) || !record(report) || report.schemaVersion !== 1 ||
      report.measurementVersion !== CORPUS_MEASUREMENT_VERSION ||
      !/^[a-f0-9]{40}$/.test(expectedSha ?? '') || report.commitSha !== expectedSha ||
      !/^[a-f0-9]{64}$/.test(manifest.corpusSha256 ?? '') ||
      report.corpusSha256 !== manifest.corpusSha256 ||
      !count(manifest.actualCount) || manifest.actualCount === 0 ||
      report.totalFunctions !== manifest.actualCount) {
    fail('expected the requested SHA, corpus hash, measurement version and complete function count');
  }
  if (!record(manifest.strataCounts) || !record(report.byStratum)) fail('missing strata');
  const expected = Object.entries(manifest.strataCounts);
  if (expected.some(([, size]) => !count(size)) ||
      expected.reduce((sum, [, size]) => sum + size, 0) !== manifest.actualCount) {
    fail('invalid manifest strata');
  }
  const observed = expected.filter(([, size]) => size > 0);
  if (Object.keys(report.byStratum).length !== observed.length ||
      observed.some(([id]) => !Object.hasOwn(report.byStratum, id))) fail('incomplete or unexpected strata');

  function validateSummary(summary, total, label) {
    if (!record(summary) || additive.some(key => !count(summary[key])) || summary.total !== total ||
        summary.successCount > total || summary.emptyOutputCount > summary.successCount ||
        (summary.successCount === 0 && summary.totalBytes !== 0) ||
        summary.clangCheckedCount !== summary.successCount || summary.clangPassCount > summary.clangCheckedCount ||
        summary.successRate !== rate(summary.successCount, total) ||
        summary.clangPassRate !== rate(summary.clangPassCount, summary.clangCheckedCount)) {
      fail('invalid counts or rates in ' + label);
    }
    const status = summary.statusCounts;
    if (!record(status) || Object.entries(status).some(([key, value]) => !integerKey.test(key) || !count(value)) ||
        Object.values(status).reduce((sum, value) => sum + value, 0) !== total ||
        (status['0'] ?? 0) !== summary.successCount) fail('incomplete terminal counts in ' + label);
  }
  validateSummary(report.overall, manifest.actualCount, 'overall');
  for (const [id, size] of observed) validateSummary(report.byStratum[id], size, id);
  const summaries = observed.map(([id]) => report.byStratum[id]);
  for (const key of additive) {
    if (summaries.reduce((sum, row) => sum + row[key], 0) !== report.overall[key]) {
      fail('strata do not reconcile for ' + key);
    }
  }
  for (const key of new Set([...Object.keys(report.overall.statusCounts),
    ...summaries.flatMap(row => Object.keys(row.statusCounts))])) {
    if (summaries.reduce((sum, row) => sum + (row.statusCounts[key] ?? 0), 0) !==
        (report.overall.statusCounts[key] ?? 0)) fail('strata do not reconcile for terminal status ' + key);
  }

  // The verified corpus builder assigns contiguous IDs. Do not require the
  // baseline and candidate to emit the same functions.
  const metrics = report.functionMetrics;
  if (!record(metrics) || Object.keys(metrics).length !== report.overall.successCount) {
    fail('expected metrics for every successful output');
  }
  let undeclared = 0, empty = 0;
  for (const [idx, tuple] of Object.entries(metrics)) {
    if (!integerKey.test(idx) || Number(idx) >= manifest.actualCount || !Array.isArray(tuple) ||
        tuple.length !== 2 || !count(tuple[0]) || !count(tuple[1])) fail('invalid function metrics at ' + idx);
    undeclared += tuple[0];
    empty += tuple[1];
  }
  if (undeclared !== report.overall.undeclaredNames || empty !== report.overall.emptyBlocks) {
    fail('function metrics do not reconcile with overall');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , reportPath, expectedSha, manifestPath] = process.argv;
  try {
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    validateQualityReport(read(reportPath), read(manifestPath), expectedSha);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
