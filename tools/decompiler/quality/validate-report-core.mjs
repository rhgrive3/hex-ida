import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const count = value => Number.isSafeInteger(value) && value >= 0;
export const integerKey = /^(0|[1-9][0-9]*)$/;
export const fail = detail => { throw new Error('G-RECOMPILE report validation failed: ' + detail); };

// Historical diagnostics may predate version, strata and function metrics.
// Both modes must prove exact corpus identity and complete terminal counts.
export function validateReportEnvelope(report, manifest, expectedSha) {
  if (!record(manifest) || !record(report) || report.schemaVersion !== 1 ||
      !/^[a-f0-9]{40}$/.test(expectedSha ?? '') || report.commitSha !== expectedSha ||
      !/^[a-f0-9]{64}$/.test(manifest.corpusSha256 ?? '') ||
      report.corpusSha256 !== manifest.corpusSha256 ||
      !count(manifest.actualCount) || manifest.actualCount === 0 ||
      report.totalFunctions !== manifest.actualCount) {
    fail('expected the requested SHA, corpus hash and complete function count');
  }
  const status = report.overall?.statusCounts;
  if (report.overall?.total !== manifest.actualCount || !record(status) ||
      Object.entries(status).some(([key, value]) => !integerKey.test(key) || !count(value)) ||
      Object.values(status).reduce((sum, value) => sum + value, 0) !== manifest.actualCount) {
    fail('expected a terminal status for every measured function');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , reportPath, expectedSha, manifestPath] = process.argv;
  try {
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    validateReportEnvelope(read(reportPath), read(manifestPath), expectedSha);
  } catch (error) {
    console.error('G-RECOMPILE report validation failed: ' + error.message.replace(/^G-RECOMPILE report validation failed: /, ''));
    process.exitCode = 1;
  }
}
