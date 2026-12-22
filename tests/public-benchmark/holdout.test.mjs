import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SUBJECT_RESULT_SCHEMA } from '../../tools/validation/public-benchmark/outcome.mjs';

const script = 'tools/validation/ida-supremacy/holdout-check.mjs';

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-holdout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('REG-HOLDOUT-EXIT: a crashed subject leaves a failing summary without reporting zero partials', (t) => {
  const out = workspace(t);
  const config = path.join(out, 'config.json');
  fs.writeFileSync(config, JSON.stringify([{ name: 'missing', binary: path.join(out, 'missing.so') }]));
  const result = spawnSync(process.execPath, [script, '--config', config, '--out', out], { encoding: 'utf8' });
  const summary = JSON.parse(fs.readFileSync(path.join(out, 'holdout-summary.json')));
  assert.equal(result.status, 1, result.stdout);
  assert.equal(summary.results[0].state, 'CRASH');
  assert.match(fs.readFileSync(path.join(out, 'missing.err.log'), 'utf8'), /opening product/);
  assert.equal(summary.gates.c8_partial_le_10pct, false);
  assert.doesNotMatch(result.stdout, /partial=0\.0%/);
});

test('REG-HOLDOUT-EXIT: timed out, empty and nonzero-exit subjects cannot pass even with valid JSON', async (t) => {
  const { measureHoldouts } = await import('../../tools/validation/ida-supremacy/holdout-check.mjs');
  const out = workspace(t);
  const entries = ['base', 'stripped', 'timeout', 'empty', 'badexit'].map(name => ({
    name, binary: import.meta.filename, strippedOf: name === 'stripped' ? 'base' : null,
  }));
  const summary = measureHoldouts(entries, out, (_bin, output) => {
    const name = path.basename(output, '.json');
    const functions = name === 'empty' ? [] : [{ state: 'PASS', pseudocode: 'void f(void) {}' }];
    fs.writeFileSync(output, JSON.stringify({ schema: SUBJECT_RESULT_SCHEMA, state: 'PASS', functions }));
    if (name === 'timeout') return { error: { code: 'ETIMEDOUT' }, signal: 'SIGTERM', exitCode: null, elapsedMs: 600000 };
    return { exitCode: name === 'badexit' ? 1 : 0, elapsedMs: 100 };
  });
  assert.deepEqual(summary.results.map(r => r.state), ['PASS', 'PASS', 'TIMEOUT', 'ERROR', 'ERROR']);
  assert.equal(summary.results[1].strippedDiscoveryRatio, 1);
  assert.equal(summary.results.length, entries.length);
  assert.equal(summary.gates.c8_partial_le_10pct, false);
  assert.equal(summary.gates.c12_mapping_symbols_eq_0, false);
});
