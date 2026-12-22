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

test('REG-HOLDOUT-GATES: a successful measurement must still satisfy each quality threshold', (t) => {
  // Run the real CLI and parser with a deterministic successful subject.
  const root = workspace(t);
  const cli = path.join(root, script);
  const bench = path.resolve(path.dirname(cli), '../public-benchmark');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.mkdirSync(bench);
  fs.copyFileSync(script, cli);
  for (const file of ['run-case.mjs', 'metrics.mjs', 'outcome.mjs']) {
    fs.copyFileSync(path.resolve('tools/validation/public-benchmark', file), path.join(bench, file));
  }
  fs.writeFileSync(path.join(bench, 'subject.mjs'), `
    import fs from 'node:fs';
    process.stdout.write(fs.readFileSync(process.argv[2]));
  `);
  const input = (name, count, partial = 0, machines = 0, mapping = false) => {
    const binary = path.join(root, name + '.input');
    const functions = Array.from({ length: count }, (_, i) => ({
      name: mapping && !i ? '$x.0' : 'f' + i, state: 'PASS',
      completeness: i < partial ? 'partial' : 'complete',
      pseudocode: i < machines ? 'switch (__hex_state) {}' : 'return 0;',
    }));
    fs.writeFileSync(binary, JSON.stringify({ schema: SUBJECT_RESULT_SCHEMA, state: 'PASS', functions }));
    return { name, binary };
  };
  const check = (base, strippedCount, expected) => {
    const config = path.join(root, 'config.json');
    const stripped = { ...input('stripped', strippedCount), strippedOf: base.name };
    fs.writeFileSync(config, JSON.stringify([base, stripped]));
    const result = spawnSync(process.execPath, [cli, '--config', config, '--out', root], { encoding: 'utf8' });
    assert.equal(result.status, expected ? 1 : 0, result.stderr || result.stdout);
    const summary = JSON.parse(fs.readFileSync(path.join(root, 'holdout-summary.json')));
    assert.deepEqual(summary.results.map(r => r.state), ['PASS', 'PASS']);
    assert.deepEqual(Object.keys(summary.gates).filter(k => !summary.gates[k]), expected ? [expected] : []);
    if (expected) assert.ok(result.stderr.includes(expected), result.stderr);
  };
  check(input('base', 100, 10, 1), 98, null);
  check(input('base', 100, 0, 0, true), 100, 'c12_mapping_symbols_eq_0');
  // All three failures round to their passing limits at four decimal places.
  check(input('base', 2009, 201), 2009, 'c8_partial_le_10pct');
  check(input('base', 299, 3, 3), 299, 'c8_state_machine_le_1pct');
  check(input('base', 999), 979, 'c10_stripped_discovery_ge_98pct');
});
