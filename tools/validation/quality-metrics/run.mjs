import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createQualityMetrics, evaluateQualityThresholds } from '../../../js/platform/quality-metrics.js';
import { corpus } from './corpus.mjs';
import { superviseCase } from './supervise.mjs';
import { formatJSON, formatMarkdown } from './scorecard.mjs';

const { values } = parseArgs({ options: {
  json: { type: 'boolean' }, out: { type: 'string' }, 'check-gates': { type: 'boolean' },
  thresholds: { type: 'string' },
} });
const thresholds = JSON.parse(readFileSync(values.thresholds ?? new URL('./thresholds.json', import.meta.url), 'utf8'));
const metrics = createQualityMetrics();
for (const fixture of corpus()) metrics.recordRun(await superviseCase(fixture));
const snapshot = metrics.snapshot();
const gates = evaluateQualityThresholds(snapshot, thresholds);
const report = { snapshot, thresholds, gates };
const text = values.json ? formatJSON(report) : formatMarkdown(report);
if (values.out) {
  const temporary = values.out + '.' + process.pid + '.tmp';
  writeFileSync(temporary, text, { flag: 'wx' });
  try { renameSync(temporary, values.out); }
  finally { rmSync(temporary, { force: true }); }
}
process.stdout.write(text);
if (values['check-gates'] && !gates.pass) process.exitCode = 1;
