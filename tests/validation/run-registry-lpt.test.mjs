/**
 * run-registry: deterministic LPT sharding and node-test batching.
 *
 * Sharding only decides which shard runs a test, so the contract is: union of
 * shards == lane, shards pairwise disjoint, deterministic, and a broken timing
 * table degrades to round robin instead of dropping tests. Batching must be
 * invisible: every status, count and exit-relevant verdict equals the unbatched
 * run, including for failing, hanging, XPASS, expired and early-exit files.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildTimingTable } from '../../tools/validation/build-registry-timings.mjs';
import {
  TIMINGS_SCHEMA, entryWeight, loadTimings, planPool, runRegistry, selectEntries,
} from '../../tools/validation/run-registry.mjs';

// When this file itself runs under `node --test`, spawned `node --test` children
// would inherit NODE_TEST_CONTEXT and behave as nested reporters. The fixture
// runs below need the plain runner behaviour the registry sees in CI.
delete process.env.NODE_TEST_CONTEXT;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const key = (e) => `${e.registry}\0${e.path}`;

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

// ---------------------------------------------------------------- sharding

for (const lane of ['pr-fast', 'pr-full']) {
  test(`lpt shards of ${lane} are disjoint and their union is exactly the lane`, () => {
    const all = selectEntries({ lane });
    assert.ok(all.length > 0);
    const allKeys = all.map(key);
    for (const total of [1, 2, 3, 4]) {
      const warnings = [];
      const seen = new Set();
      let count = 0;
      for (let index = 1; index <= total; index += 1) {
        const part = selectEntries({ lane, shard: `${index}/${total}`, onWarning: (m) => warnings.push(m) });
        count += part.length;
        for (const e of part) {
          assert.ok(!seen.has(key(e)), `${e.path} is in two shards of ${total}`);
          seen.add(key(e));
        }
      }
      assert.deepEqual(warnings, [], 'the committed timing table must be usable');
      assert.equal(count, all.length, `shards 1..${total} dropped or duplicated entries`);
      assert.deepEqual([...seen].sort(), [...allKeys].sort());
    }
  });
}

test('lpt sharding is deterministic and keeps shard entries path-sorted', () => {
  for (const index of [1, 2, 3, 4]) {
    const a = selectEntries({ lane: 'pr-fast', shard: `${index}/4` });
    const b = selectEntries({ lane: 'pr-fast', shard: `${index}/4` });
    assert.deepEqual(a.map(key), b.map(key));
    const paths = a.map((e) => e.path);
    assert.deepEqual(paths, [...paths].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
  }
});

test('lpt balances the committed weights at least as well as round robin', () => {
  const timings = loadTimings(ROOT);
  assert.equal(timings.ok, true);
  const load = (entries) => entries.reduce((sum, e) => sum + entryWeight(e, timings), 0);
  for (const lane of ['pr-fast', 'pr-full']) {
    const spread = (strategy) => {
      const loads = [1, 2, 3, 4].map((i) => load(selectEntries({ lane, shard: `${i}/4`, shardStrategy: strategy })));
      return Math.max(...loads) - Math.min(...loads);
    };
    assert.ok(spread('lpt') <= spread('rr'), `${lane}: lpt spread must not exceed rr spread`);
  }
});

test('rr strategy is the old round robin over the path-sorted lane', () => {
  const all = selectEntries({ lane: 'pr-fast' });
  for (const index of [1, 2, 3, 4]) {
    const part = selectEntries({ lane: 'pr-fast', shard: `${index}/4`, shardStrategy: 'rr' });
    assert.deepEqual(part.map(key), all.filter((_, i) => i % 4 === index - 1).map(key));
  }
  assert.throws(() => selectEntries({ lane: 'pr-fast', shard: '1/2', shardStrategy: 'nope' }), /shard-strategy/);
});

test('a missing or malformed timing table falls back to round robin with a warning and drops nothing', () => {
  const dir = tmpDir('hex-timings');
  const bad = {
    'not json': '{ nope',
    'wrong schema': JSON.stringify({ schema: 'other', durationsMs: { a: 1 } }),
    'not an object': '[1,2,3]',
    'no durations': JSON.stringify({ schema: TIMINGS_SCHEMA }),
    'no usable rows': JSON.stringify({ schema: TIMINGS_SCHEMA, durationsMs: { a: -1, b: 'x', c: null } }),
  };
  const all = selectEntries({ lane: 'pr-fast' });
  const rr = selectEntries({ lane: 'pr-fast', shard: '2/4', shardStrategy: 'rr' });
  const files = Object.entries(bad).map(([name, text]) => {
    const file = path.join(dir, `${name.replace(/ /g, '-')}.json`);
    fs.writeFileSync(file, text);
    return [name, file];
  });
  files.push(['missing', path.join(dir, 'does-not-exist.json')]);
  for (const [name, file] of files) {
    const warnings = [];
    const part = selectEntries({ lane: 'pr-fast', shard: '2/4', timingsFile: file, onWarning: (m) => warnings.push(m) });
    assert.deepEqual(part.map(key), rr.map(key), `${name}: expected the round-robin split`);
    assert.equal(warnings.length, 1, `${name}: expected exactly one warning`);
    assert.match(warnings[0], /round-robin/);
    const union = [1, 2, 3, 4].flatMap((i) => selectEntries({ lane: 'pr-fast', shard: `${i}/4`, timingsFile: file }).map(key));
    assert.deepEqual(union.sort(), all.map(key).sort(), `${name}: tests were dropped`);
  }
});

test('partially unusable rows are ignored and unknown paths get the median weight', () => {
  const dir = tmpDir('hex-timings');
  const file = path.join(dir, 't.json');
  fs.writeFileSync(file, JSON.stringify({ schema: TIMINGS_SCHEMA, durationsMs: { 'a.mjs': 10, 'b.mjs': 30, 'c.mjs': 'bad', 'd.mjs': 0 } }));
  const t = loadTimings(ROOT, file);
  assert.equal(t.ok, true);
  assert.equal(t.durations.size, 2);
  assert.equal(t.fallbackMs, 20);
  assert.equal(entryWeight({ path: 'zzz.mjs' }, t), 20);
  assert.equal(entryWeight({ path: 'a.mjs' }, t), 10);
  assert.ok(entryWeight({ path: 'a.mjs', serial: true }, t) > 10);
});

test('the committed timing table is well formed and records its source runs', () => {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools/validation/registry-timings.json'), 'utf8'));
  assert.equal(data.schema, TIMINGS_SCHEMA);
  assert.ok(Array.isArray(data.generatedFrom) && data.generatedFrom.length > 0);
  assert.ok(Object.keys(data.durationsMs).length > 1000);
});

test('buildTimingTable keeps only positive finite durations and the larger observation', () => {
  const table = buildTimingTable([
    { details: [{ path: 'a', durationMs: 5 }, { path: 'b', durationMs: 0 }, { path: 'c', durationMs: 'x' }, { durationMs: 3 }] },
    { details: [{ path: 'a', durationMs: 9.4 }] },
    null,
  ], ['1']);
  assert.deepEqual(table, { schema: TIMINGS_SCHEMA, generatedFrom: ['1'], durationsMs: { a: 9 } });
});

test('REG-TIMINGS-PUBLISH: preserve previous weights on absent evidence or failed write', (t) => {
  const dir = tmpDir('hex-timing-publish');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'table.json');
  const input = path.join(dir, 'run.json');
  const prior = JSON.stringify({ schema: TIMINGS_SCHEMA, generatedFrom: [], durationsMs: { old: 42 } });
  fs.writeFileSync(out, prior);
  const run = (...extra) => spawnSync(process.execPath, [
    ...extra, path.join(ROOT, 'tools/validation/build-registry-timings.mjs'),
    '--out', out, input,
  ], { encoding: 'utf8' });
  fs.writeFileSync(input, '{"details":[]}');
  assert.notEqual(run().status, 0);
  assert.equal(fs.readFileSync(out, 'utf8'), prior);

  fs.writeFileSync(input, '{"details":[{"path":"tiny","durationMs":0.2}]}');
  const preload = path.join(dir, 'partial.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const write = fs.writeFileSync;',
    "fs.writeFileSync = (file, text, opts) => { write(file, text.slice(0, 8), opts); throw new Error('injected short write'); };",
  ].join('\n'));
  const partial = run('--import', preload);
  assert.notEqual(partial.status, 0);
  assert.match(partial.stderr, /injected short write/);
  assert.equal(fs.readFileSync(out, 'utf8'), prior);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['partial.mjs', 'run.json', 'table.json']);
  const ok = run();
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(loadTimings(ROOT, out).durations, new Map([['tiny', 1]]));
});

test('REG-TIMINGS-PUBLISH: preserve shared permissions; refuse split hardlinks', { skip: process.platform === 'win32' }, (t) => {
  const dir = tmpDir('hex-timing-mode');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'table.json');
  const input = path.join(dir, 'run.json');
  fs.writeFileSync(input, '{"details":[{"path":"valid","durationMs":3}]}');
  const cli = () => spawnSync(process.execPath, [
    '--import', 'data:text/javascript,process.umask(0o077)',
    path.join(ROOT, 'tools/validation/build-registry-timings.mjs'), '--out', out, input,
  ], { encoding: 'utf8' });
  assert.equal(cli().status, 0);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  fs.chmodSync(out, 0o664);
  assert.equal(cli().status, 0);
  assert.equal(fs.statSync(out).mode & 0o777, 0o664);
  const alias = path.join(dir, 'other.json');
  fs.linkSync(out, alias);
  const before = fs.readFileSync(out);
  fs.writeFileSync(input, '{"details":[{"path":"different","durationMs":2}]}');
  const blocked = cli();
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /hard-linked/);
  assert.deepEqual(fs.readFileSync(out), before);
  assert.deepEqual(fs.readFileSync(alias), before);
  assert.equal(fs.statSync(out).ino, fs.statSync(alias).ino);
});

test('CLI: --shard-strategy rr/lpt list the same lane, a bogus strategy fails', () => {
  const run = (...extra) => spawnSync(process.execPath, ['tools/validation/run-registry.mjs', '--lane', 'pr-full', '--list', ...extra], { cwd: ROOT, encoding: 'utf8' });
  const rr = run('--shard', '1/4', '--shard-strategy', 'rr');
  assert.equal(rr.status, 0);
  assert.equal(rr.stdout.trim().split('\n').length, selectEntries({ lane: 'pr-full', shard: '1/4', shardStrategy: 'rr' }).length);
  const lpt = run('--shard', '1/4');
  assert.equal(lpt.status, 0);
  assert.equal(lpt.stdout.trim().split('\n').length, selectEntries({ lane: 'pr-full', shard: '1/4' }).length);
  assert.notEqual(run('--shard', '1/4', '--shard-strategy', 'bogus').status, 0);
});

// ---------------------------------------------------------------- batching

const HANG_BUDGET_MS = 3000;
const FAR_FUTURE = '2999-01-01';

function writeFixtureRepo() {
  const root = tmpDir('hex-registry-batch');
  const dir = path.join(root, 'tests');
  fs.mkdirSync(dir, { recursive: true });
  const header = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";
  const files = {
    'pass-a.test.mjs': `${header}test('a', () => { assert.equal(1, 1); });\n`,
    'pass-b.test.mjs': `${header}test('b', async () => { await new Promise((r) => setTimeout(r, 30)); });\ntest('b2', () => {});\n`,
    'pass-c.test.mjs': `${header}test('c', () => {});\n`,
    'pass-d.test.mjs': `${header}test('d', () => {});\n`,
    'pass-e.test.mjs': `${header}test('e', () => {});\n`,
    'fail.test.mjs': `${header}test('boom', () => { assert.equal(1, 2); });\ntest('fine', () => {});\n`,
    'import-throws.test.mjs': "throw new Error('boom at import');\n",
    // Failing test, but the process forces a zero exit code.
    'exitcode-zero.test.mjs': `${header}test('lies', () => { assert.equal(1, 2); });\nprocess.on('exit', () => { process.exitCode = 0; });\n`,
    // Early exit before any assertion ran: node --test counts the file as passing.
    'early-exit.test.mjs': `${header}test('never runs', () => { assert.equal(1, 2); });\nprocess.exit(0);\n`,
    'early-exit-nonzero.test.mjs': `${header}test('never runs', () => {});\nprocess.exit(3);\n`,
    'hang-a.test.mjs': `${header}test('hang', () => new Promise(() => { setInterval(() => {}, 1000); }));\n`,
    'xpass.test.mjs': `${header}test('now passes', () => {});\n`,
    'kf-still-failing.test.mjs': `${header}test('still red', () => { assert.fail('red'); });\n`,
    'expired.test.mjs': `${header}test('passes but expired', () => {});\n`,
    'expired-failing.test.mjs': `${header}test('red and expired', () => { assert.fail('red'); });\n`,
    'needs.test.mjs': `${header}test('needs fixtures', () => { assert.fail('must be skipped'); });\n`,
    'serial.test.mjs': `${header}test('serial', () => {});\n`,
    'script.mjs': "console.log('script ok');\n",
    'script-fails.mjs': 'process.exit(2);\n',
    'leaver.test.mjs': `${header}import { spawn } from 'node:child_process';\nimport fs from 'node:fs';\n`
      + "test('leaves a child behind', () => {\n"
      + "  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });\n"
      + "  child.unref();\n  fs.writeFileSync(new URL('./leaver.pid', import.meta.url), String(child.pid));\n});\n",
    'envprobe.test.mjs': `${header}import fs from 'node:fs';\n`
      + "test('env', () => { fs.writeFileSync(new URL('./env.out', import.meta.url), process.env.HEX_PHASE8_METRIC_WORKERS ?? '<unset>'); });\n",
  };
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return root;
}

const nt = (name, extra = {}) => ({ path: `tests/${name}`, runner: 'node-test', lane: 'pr-fast', ...extra });
const kf = (expires) => ({ reason: 'fixture', owner: 'T', expires });

function fixtureRegistry() {
  return [{
    file: 'tests/registry/fixture.json',
    owner: 'FIX',
    tests: [
      nt('pass-a.test.mjs'), nt('pass-b.test.mjs'), nt('pass-c.test.mjs'), nt('pass-d.test.mjs'), nt('pass-e.test.mjs'),
      nt('fail.test.mjs'),
      nt('import-throws.test.mjs'),
      nt('exitcode-zero.test.mjs'),
      nt('early-exit.test.mjs'),
      nt('early-exit-nonzero.test.mjs'),
      nt('xpass.test.mjs', { knownFailing: kf(FAR_FUTURE) }),
      nt('kf-still-failing.test.mjs', { knownFailing: kf(FAR_FUTURE) }),
      nt('expired.test.mjs', { knownFailing: kf('2020-01-01') }),
      nt('expired-failing.test.mjs', { knownFailing: kf('2020-01-01') }),
      nt('needs.test.mjs', { needs: ['fixtures:large'] }),
      nt('serial.test.mjs', { serial: true }),
      { path: 'tests/script.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/script-fails.mjs', runner: 'node-script', lane: 'pr-fast' },
      { path: 'tests/nope.mjs', runner: 'mystery', lane: 'pr-fast' },
      nt('leaver.test.mjs'),
    ],
  }];
}

function comparable(res) {
  const { details, durationMs, ...counts } = res;
  return {
    counts,
    byPath: Object.fromEntries(details.map((d) => [d.path, { status: d.status, reason: d.reason == null ? null : String(d.reason).replace(/\d+ms/, 'Nms'), expires: d.expires ?? null, passedNow: d.passedNow ?? null, runner: d.runner, registry: d.registry }])),
    order: details.map((d) => d.path),
  };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitDead(pid, ms = 3000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return !alive(pid);
}

test('batching is invisible: failing, xpass, expired, early-exit, import-error, leftover-child files match the unbatched run', async () => {
  const root = writeFixtureRepo();
  const registries = fixtureRegistry();
  const common = { repoRoot: root, lane: 'pr-fast', registries, jobs: 2, timeoutMs: 20_000, now: new Date('2026-12-04T00:00:00Z') };

  const off = await runRegistry({ ...common, batch: false });
  const pidOff = Number(fs.readFileSync(path.join(root, 'tests/leaver.pid'), 'utf8'));
  assert.ok(await waitDead(pidOff), 'unbatched run left a child alive');
  fs.rmSync(path.join(root, 'tests/leaver.pid'));

  for (const chunk of [2, 3, 6]) {
    const on = await runRegistry({ ...common, batch: true, batchChunkFiles: chunk });
    assert.deepEqual(comparable(on), comparable(off), `chunk size ${chunk}: batched result differs from unbatched`);
    assert.ok(on.batching.chunks > 0, 'batching must actually have been exercised');
    assert.ok(on.batching.batchedPass > 0);
    const pidOn = Number(fs.readFileSync(path.join(root, 'tests/leaver.pid'), 'utf8'));
    assert.ok(await waitDead(pidOn), `chunk size ${chunk}: batched run left a child alive`);
    fs.rmSync(path.join(root, 'tests/leaver.pid'));
    // Only entries the batch could not prove clean were re-run alone.
    assert.ok(on.batching.rerun >= 4, 'fail / import-throws / exitcode-zero / early-exit-nonzero must go through the unbatched path');
  }

  // Spot-check the verdicts themselves, not only on == off.
  const status = comparable(off).byPath;
  assert.equal(status['tests/pass-a.test.mjs'].status, 'passed');
  assert.equal(status['tests/fail.test.mjs'].status, 'failed');
  assert.equal(status['tests/import-throws.test.mjs'].status, 'failed');
  assert.equal(status['tests/exitcode-zero.test.mjs'].status, 'failed');
  assert.equal(status['tests/early-exit.test.mjs'].status, 'passed');
  assert.equal(status['tests/early-exit-nonzero.test.mjs'].status, 'failed');
  assert.equal(status['tests/xpass.test.mjs'].status, 'xpass');
  assert.equal(status['tests/kf-still-failing.test.mjs'].status, 'known-failing');
  assert.equal(status['tests/expired.test.mjs'].status, 'expired-known-failing');
  assert.equal(status['tests/expired.test.mjs'].passedNow, true);
  assert.equal(status['tests/expired-failing.test.mjs'].status, 'expired-known-failing');
  assert.equal(status['tests/needs.test.mjs'].status, 'skipped');
  assert.equal(status['tests/nope.mjs'].status, 'failed');
});

test('batched failures keep their failure tail (they are re-run through the unbatched path)', async () => {
  const root = writeFixtureRepo();
  const registries = [{ file: 'r.json', owner: 'FIX', tests: [nt('pass-a.test.mjs'), nt('fail.test.mjs'), nt('pass-c.test.mjs')] }];
  const res = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 1, timeoutMs: 20_000, batch: true, batchChunkFiles: 3 });
  const failed = res.details.find((d) => d.path === 'tests/fail.test.mjs');
  assert.equal(failed.status, 'failed');
  // TAP (Node 22) ends with the summary; the spec reporter (Node 24) ends
  // with the failing test's assertion. Either way the tail is the failure.
  assert.match(failed.tail, /# fail 1|\bboom\b[\s\S]*1 !== 2/);
  assert.equal(res.passed, 2);
  assert.equal(res.failed, 1);
  assert.equal(res.batching.rerun, 1);
});

test('a hanging file is killed at its own budget, re-run alone, and the rest of the chunk still passes', async () => {
  const root = writeFixtureRepo();
  const withBudget = (name, extra = {}) => nt(name, { timeoutMs: HANG_BUDGET_MS, ...extra });
  const registries = [{
    file: 'r.json',
    owner: 'FIX',
    tests: [withBudget('pass-a.test.mjs'), withBudget('hang-a.test.mjs'), withBudget('pass-c.test.mjs'), withBudget('pass-d.test.mjs')],
  }];
  const common = { repoRoot: root, lane: 'pr-fast', registries, jobs: 1, timeoutMs: 60_000 };
  const off = await runRegistry({ ...common, batch: false });
  const started = Date.now();
  const on = await runRegistry({ ...common, batch: true, batchChunkFiles: 4 });
  const wall = Date.now() - started;
  assert.deepEqual(comparable(on), comparable(off));
  const hang = on.details.find((d) => d.path === 'tests/hang-a.test.mjs');
  assert.equal(hang.status, 'failed');
  assert.match(hang.reason, /^timeout after/);
  assert.equal(on.passed, 3);
  assert.equal(on.failed, 1);
  assert.equal(on.batching.rerun >= 1, true);
  // One kill of the chunk at the hang's budget + one lone re-run of the hang
  // (+ re-runs of anything after it): never more than a few budgets.
  assert.ok(wall < HANG_BUDGET_MS * 4 + 15_000, `hang chunk took ${wall}ms`);
});

test('entries with different budgets never share a chunk and keep their own timeout', async () => {
  const root = writeFixtureRepo();
  const registries = [{
    file: 'r.json',
    owner: 'FIX',
    tests: [nt('pass-a.test.mjs', { timeoutMs: 15_000 }), nt('pass-c.test.mjs', { timeoutMs: 16_000 }), nt('hang-a.test.mjs', { timeoutMs: 1500 })],
  }];
  const res = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 1, timeoutMs: 60_000, batch: true, batchChunkFiles: 3 });
  assert.equal(res.batching.chunks, 0);
  assert.equal(res.passed, 2);
  const hang = res.details.find((d) => d.path === 'tests/hang-a.test.mjs');
  assert.equal(hang.status, 'failed');
  assert.match(hang.reason, /^timeout after 1\d{3}ms$/);
});

test('serial entries stay alone after the pool and are never batched', async () => {
  const root = writeFixtureRepo();
  const registries = [{ file: 'r.json', owner: 'FIX', tests: [nt('serial.test.mjs', { serial: true }), nt('pass-a.test.mjs'), nt('pass-b.test.mjs')] }];
  const res = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 2, timeoutMs: 20_000, batch: true, batchChunkFiles: 2 });
  assert.equal(res.details.at(-1).path, 'tests/serial.test.mjs');
  assert.equal(res.passed, 3);
  assert.equal(res.batching.chunks, 1);
});

test('batching can be disabled and dry-run never batches', async () => {
  const root = writeFixtureRepo();
  const registries = fixtureRegistry();
  const off = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 2, timeoutMs: 20_000, batch: false });
  assert.equal(off.batching.chunks, 0);
  const dry = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 2, dryRun: true, batch: true, batchChunkFiles: 3 });
  assert.equal(dry.batching.chunks, 0);
  assert.equal(dry.details.every((d) => d.status !== 'passed'), true);
  const run = (...args) => spawnSync(process.execPath, ['tools/validation/run-registry.mjs', '--lane', 'pr-full', '--dry-run', ...args], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, HEX_REGISTRY_BATCH: '0' },
  });
  assert.equal(run('--owner', 'WO-1').status, 0);
});

test('#10196 invalid registry owners fail before selecting a lane', () => {
  for (const args of [['--owner'], ['--owner', '--dry-run'], ['--owner', 'NO-SUCH-OWNER'],
    ['--owner=NO-SUCH-OWNER'], ['--owner', 'WO-1', '--owner', 'WO-2']]) {
    const result = spawnSync(process.execPath, ['tools/validation/run-registry.mjs', '--list', ...args],
      { cwd: ROOT, encoding: 'utf8' });
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /--owner/);
  }
});

test('#10196 explicit filters cannot produce an empty successful gate', () => {
  const run = (...args) => spawnSync(process.execPath, ['tools/validation/run-registry.mjs', ...args],
    { cwd: ROOT, encoding: 'utf8' });
  for (const mode of [[], ['--dry-run'], ['--list']]) {
    assert.equal(run('--lane', 'pr-fast', '--owner', 'independent-verify', ...mode).status, 2);
    assert.equal(run('--lane=nightly', '--owner=independent-verify', '--shard=2/2', ...mode).status, 2);
  }
  assert.equal(run('--list', '--shard').status, 2);
  assert.equal(run('--list', '--lane=nightly', '--owner=independent-verify', '--shard=1/2').status, 0);
});

test('the batch summary object is not part of the JSON summary fields', async () => {
  const root = writeFixtureRepo();
  const registries = [{ file: 'r.json', owner: 'FIX', tests: [nt('pass-a.test.mjs'), nt('pass-c.test.mjs')] }];
  const res = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 1, timeoutMs: 20_000, batch: true, batchChunkFiles: 2 });
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(res))).sort(), [
    'details', 'durationMs', 'expiredKnownFailing', 'failed', 'knownFailing', 'lane', 'passed', 'selected', 'shard', 'skipped', 'xpass',
  ]);
});

test('phase8 metric workers default to 1 under the pool unless already set', async () => {
  const root = writeFixtureRepo();
  const registries = [{ file: 'r.json', owner: 'FIX', tests: [nt('envprobe.test.mjs')] }];
  const read = () => fs.readFileSync(path.join(root, 'tests/env.out'), 'utf8');
  const saved = process.env.HEX_PHASE8_METRIC_WORKERS;
  try {
    delete process.env.HEX_PHASE8_METRIC_WORKERS;
    await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 2, timeoutMs: 20_000, batch: false });
    assert.equal(read(), '1');
    await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 1, timeoutMs: 20_000, batch: false });
    assert.equal(read(), '<unset>');
    process.env.HEX_PHASE8_METRIC_WORKERS = '3';
    await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 2, timeoutMs: 20_000, batch: false });
    assert.equal(read(), '3');
  } finally {
    if (saved === undefined) delete process.env.HEX_PHASE8_METRIC_WORKERS; else process.env.HEX_PHASE8_METRIC_WORKERS = saved;
  }
});

test('native timeout permits the compiler owner to clean up before hard kill', {
  skip: process.platform === 'win32',
}, async t => {
  const root = tmpDir('native-timeout');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.writeFileSync(path.join(root, 'scripts/run-cpp-native-tests.mjs'), `
    import fs from 'node:fs';
    process.once('SIGTERM', () => {
      fs.writeFileSync('cleaned', 'yes');
      process.exit(0);
    });
    setInterval(() => {}, 100);
  `);
  const registries = [{ file: 'r.json', owner: 'FIX',
    tests: [nt('native.cpp', { runner: 'cpp-native', timeoutMs: 1500 })] }];
  const res = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, jobs: 1 });
  assert.equal(res.details[0].status, 'failed');
  assert.match(res.details[0].reason, /^timeout/);
  assert.equal(fs.readFileSync(path.join(root, 'cleaned'), 'utf8'), 'yes');
});

test('REG-CLI-CANCEL: an interrupted registry reaps running work and never starts the next file', {
  skip: process.platform === 'win32', timeout: 30000,
}, async t => {
  for (const [signal, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const root = tmpDir('registry-interrupt');
    const cli = path.join(root, 'tools/validation/run-registry.mjs');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'tools/validation/run-registry.mjs'), cli);
    // #10308: exercise the real registry CLI including its newly shared
    // compiler preflight dependency. A missing module exits before ready.
    const compilerProbe = path.join(root,'tools/ci/c-compilers.mjs');
    fs.mkdirSync(path.dirname(compilerProbe),{recursive:true});
    fs.copyFileSync(path.join(ROOT,'tools/ci/c-compilers.mjs'), compilerProbe);
    fs.mkdirSync(path.join(root, 'tests/registry'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests/registry/a.json'), JSON.stringify({ owner: 'FIX', tests: [
      nt('a.mjs', { runner: 'node-script' }), nt('z.mjs', { runner: 'node-script' }),
    ] }));
    fs.writeFileSync(path.join(root, 'tests/a.mjs'), `
      import fs from 'node:fs';
      // R2-5 (this REG-CLI-CANCEL test): a reader can see an empty
      // 'ready' between creation and write. Publish the complete PID.
      fs.writeFileSync('ready.tmp', String(process.pid));
      fs.renameSync('ready.tmp', 'ready');
      setInterval(() => {}, 250);
      setTimeout(() => process.exit(0), 10000);
    `);
    fs.writeFileSync(path.join(root, 'tests/z.mjs'), "import fs from 'node:fs'; fs.writeFileSync('queued', 'started');");
    const proc = spawn(process.execPath, [cli, '--lane', 'pr-fast', '--jobs', '1', '--no-batch'], { cwd: root, stdio:'ignore' });
    const exit = new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', (code, sig) => resolve({code, sig}));
    });
    let pid = null;
    try {
      const ready = path.join(root, 'ready');
      const end = Date.now() + 6000;
      let value = '';
      while (Date.now() < end) {
        if (fs.existsSync(ready)) value = fs.readFileSync(ready, 'utf8').trim();
        if (value) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.ok(value, 'fixture child published its PID');
      pid = Number(value);
      assert.ok(Number.isInteger(pid) && pid > 0, 'fixture child has started');
      assert.ok(proc.kill(signal));
      assert.deepEqual(await exit, { code: expectedCode, sig: null });
      assert.equal(await waitDead(pid), true, 'the interrupted child must not outlive its registry');
      assert.equal(fs.existsSync(path.join(root, 'queued')), false, 'no queued test may start after interrupt');
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      if (pid > 0 && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* raced with exit */ } }
      await exit;
      fs.rmSync(root, { recursive:true, force:true });
    }
  }
});


test('REG-CLI-CANCEL: cancellation inside a batch does not count unstarted retries', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const root = tmpDir('registry-batch-interrupt');
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  fs.mkdirSync(path.join(root, 'tests'));
  const ready = path.join(root, 'ready');
  fs.writeFileSync(path.join(root, 'tests/a.test.mjs'), `
    import fs from 'node:fs';
    import test from 'node:test';
    test('ordinary wait', async () => {
      fs.writeFileSync('ready', 'yes');
      await new Promise(resolve => setTimeout(resolve, 9000));
    });
  `);
  fs.writeFileSync(path.join(root, 'tests/b.test.mjs'), 'import test from "node:test"; test("ordinary arithmetic", () => {});');
  const ctrl = new AbortController();
  const result = runRegistry({ repoRoot: root, jobs: 1, timeoutMs: 12000, batch: true,
    batchChunkFiles: 2, cancellation: ctrl.signal,
    registries: [{ owner: 'FIX', file: 'r', tests: [nt('a.test.mjs'), nt('b.test.mjs')] }] });
  try {
    const end = Date.now() + 7000;
    while (!fs.existsSync(ready) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(fs.existsSync(ready), 'a batch test must be running');
  } finally { ctrl.abort(); }
  const r = await result;
  assert.deepEqual(r.batching, { chunks: 1, batchedPass: 0, rerun: 0 });
  assert.equal(r.passed, 0);
  assert.equal(r.failed, 2);
});

// REG-CI-SCRIPT-SUMMARY (#10281): Node 22 emits test:complete without
// test:summary for top-level assertions. A speculative batch runs them twice.
test('standalone node-test entries run once, retaining their own exit status', async (t) => {
  const root = writeFixtureRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const code of [0, 3]) {
    fs.writeFileSync(path.join(root, 'tests', 'top-level.mjs'),
      "import fs from 'node:fs'; fs.appendFileSync('count','x'); process.exitCode = " + code + ";");
    fs.writeFileSync(path.join(root, 'count'), '');
    const registries = [{ tests: [
      nt('pass-a.test.mjs'), nt('top-level.mjs', { batch: false }), nt('pass-c.test.mjs'),
    ] }];
    const run = await runRegistry({ repoRoot: root, lane: 'pr-fast', registries, batch: true, batchChunkFiles: 3 });
    assert.equal(fs.readFileSync(path.join(root, 'count'), 'utf8'), 'x');
    assert.equal(run.failed, code ? 1 : 0);
    assert.equal(run.passed, code ? 2 : 3);
    assert.equal(run.batching.batchedPass, 2);
    assert.equal(run.batching.rerun, 0);
  }
});

// #10281, run 52883847284: the 332 s verifier started about 144 s into
// the pool. Starting every corpus test together previously caused timeouts.
test('REG-CI-LONG-TAIL advances only one dominant unit and keeps other chunks intact', () => {
  const units = [20, 60, 10, 10, 10, 100, 10, 10, 10, 10, 10, 10].map((weight, i) =>
    Object.freeze({ weight, indices: [i] }));
  Object.freeze(units);
  const planned = planPool(units, 4);
  assert.deepEqual(planned, [units[5], ...units.slice(0, 5), ...units.slice(6)]);
  assert.deepEqual(planPool(units, 1), units);
  assert.deepEqual(planPool(planned, 4), planned);
  const small = Array.from({ length: 100 }, (_, i) => ({ weight: i === 99 ? 2 : 1, indices: [i] }));
  assert.deepEqual(planPool(small, 4), small);
  assert.deepEqual(planPool([], 4), []);
  assert.deepEqual(planPool([{ weight: 0 }, { weight: 0 }], 2), [{ weight: 0 }, { weight: 0 }]);
});

test('REG-CI-LONG-TAIL keeps a promoted failure on its own path before the serial barrier', async (t) => {
  const root = writeFixtureRepo();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const timingsFile = path.join(root, 'timings.json');
  const files = ['a', 'b', 'c', 'd', 'e'].map(name => 'tests/' + name + '.mjs');
  const tests = files.map((path, i) => ({ path, runner: 'node-script', lane: 'pr-fast', serial: i === 4 }));
  const durationsMs = Object.fromEntries(files.map((path, i) => [path, [10, 10, 10, 100, 500][i]]));
  fs.writeFileSync(timingsFile, JSON.stringify({ schema: TIMINGS_SCHEMA, durationsMs }));
  for (const file of files) fs.writeFileSync(path.join(root, file), file === files[3] ? 'process.exitCode = 2;' : '');
  const completed = [];
  const res = await runRegistry({ repoRoot: root, lane: 'pr-fast', jobs: 2, timingsFile,
    registries: [{ tests }], onResult: detail => completed.push(detail.path) });
  assert.deepEqual(res.details.map(d => d.path), files);
  assert.deepEqual(res.details.map(d => d.status), ['passed', 'passed', 'passed', 'failed', 'passed']);
  assert.equal(res.failed, 1);
  assert.equal(completed.at(-1), files[4]);
});

// #10281: once DCE stops running a duplicate corpus, LPT puts the
// userscript host and Wrangler's embed build on the same shard.
test('both serial userscript readers see the staged build before another test replaces it', async t => {
  const root = writeFixtureRepo();
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  fs.mkdirSync(path.join(root, '.runtime-build'));
  const secrets = '.runtime-build/runtime-secrets.js';
  fs.writeFileSync(path.join(root, secrets), 'staged');
  fs.writeFileSync(path.join(root, '.runtime-build/standard-runtime.metafile.json'), '{}');
  const names = ['a-reader', 'b-builder', 'c-reader'];
  const tests = names.map((name, index) => {
    const file = 'tests/' + name + '.mjs';
    const source = index === 1
      ? `fs.writeFileSync('${secrets}', 'replaced');`
      : `assert.equal(fs.readFileSync('${secrets}', 'utf8'), 'staged');`;
    fs.writeFileSync(path.join(root, file), "import fs from 'node:fs'; import assert from 'node:assert/strict'; " + source);
    return { path:file, runner:'node-script', lane:'pr-fast', serial:true,
      needs:index === 1 ? [] : ['userscript-build'] };
  });
  const run = await runRegistry({ repoRoot:root, lane:'pr-fast', registries:[{ tests }], jobs:4 });
  assert.deepEqual(run.details.map(d => d.path), tests.map(e => e.path));
  assert.equal(run.passed, 3);
  assert.equal(fs.readFileSync(path.join(root, secrets), 'utf8'), 'replaced');
});
