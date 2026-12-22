import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SCPA_INTEGRATION_BRANCH as branch,
  loadScpaManifest, validateScpaManifest, validateScpaInventory, runCli,
} from '../../tools/validation/scpa-integration-ownership.mjs';
import { loadManifest as load7, validateFiles as validate7 } from '../../tools/validation/phase7-ownership.mjs';
import { loadManifest as load8, validateFiles as validate8 } from '../../tools/validation/phase8-ownership.mjs';
import { BASE, HEAD, LANE, githubWorkflow, ownershipLaneTrace, runOwnershipLane } from './support/ownership-lane.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const manifest = loadScpaManifest();
const inventory = Object.values(manifest.owners).flat();
const phase7Path = 'js/analysis/query/api.js';
const phase8Path = 'js/decompiler/phase8/sccp.js';
const corePath = 'js/core/identity/world.js';
const subset = [phase7Path, phase8Path, corePath];
const capture = () => { let text = ''; return { write: (chunk) => { text += chunk; }, text: () => text }; };

test('SCPA integration routes its complete explicit inventory through unchanged phase validators', () => {
  assert.equal(validateScpaManifest(manifest).size, inventory.length);
  for (const [phase, load, validate] of [[7, load7, validate7], [8, load8, validate8]]) {
    assert.equal(validate(load(), inventory).valid, false, 'the component validator must still reject the cross-phase union');
    const owned = validateScpaInventory(branch, phase, inventory);
    assert.ok(owned.length > 0 && owned.length < inventory.length);
    assert.equal(validate(load(), owned).valid, true);
    assert.equal(owned.includes(corePath), false, 'core ownership must not be relabeled as Phase 7/8');
  }
  assert.equal(validate7(load7(), [corePath]).valid, false);
  assert.equal(validate8(load8(), [corePath]).valid, false);
});

test('even an otherwise phase-owned path needs explicit integration registration', () => {
  for (const phase of [7, 8]) {
    for (const foreign of ['js/analysis/unregistered.js', 'js/decompiler/phase8/unregistered.js', 'js/semantics/ssa/build.js', 'js/ui/product.js']) {
      assert.throws(() => validateScpaInventory(branch, phase, [...subset, foreign]), /unregistered paths/);
    }
  }
});

test('the integration route cannot be activated by similar branch names or unsupported phases', () => {
  for (const other of ['', 'main', `${branch}-similar`, 'feat/scpa-functional-acceptance']) {
    assert.throws(() => validateScpaInventory(other, 7, subset), /no SCPA integration route/);
  }
  for (const phase of [0, 9, '7', null, NaN]) {
    assert.throws(() => validateScpaInventory(branch, phase, subset), /phase must be 7 or 8/);
  }
});

test('empty inventories, missing phase evidence, and malformed repository paths fail closed', () => {
  for (const files of [[], null, ['../outside.js'], ['/tmp/file'], ['js/analysis/../other.js'], ['js\\analysis\\query.js'], ['js/analysis/query/api.js\n']]) {
    assert.throws(() => validateScpaInventory(branch, 7, files), /exact repository paths/);
  }
  assert.throws(() => validateScpaInventory(branch, 7, [corePath, phase8Path]), /no Phase 7-owned paths/);
  assert.throws(() => validateScpaInventory(branch, 8, [corePath, phase7Path]), /no Phase 8-owned paths/);
});

test('manifest corruption cannot broaden ownership or contradict a phase contract', () => {
  const mutate = (change) => { const copy = structuredClone(manifest); change(copy); return copy; };
  for (const file of ['js/core/**', '../outside.js', '/tmp/file', 'js/core/[identity].js']) {
    assert.throws(() => validateScpaManifest(mutate((copy) => copy.owners.core.push(file))), /exact repository paths/);
  }
  assert.throws(() => validateScpaManifest(mutate((copy) => copy.owners.integration.push(corePath))), /duplicate SCPA ownership/);
  assert.throws(() => validateScpaManifest(mutate((copy) => { copy.owners.unknown = ['unknown.js']; })), /unknown or missing owner/);
  assert.throws(() => validateScpaManifest(mutate((copy) => { copy.branch += '-similar'; })), /invalid SCPA/);
  assert.throws(() => validateScpaManifest(mutate((copy) => {
    copy.owners.core = copy.owners.core.filter((file) => file !== corePath);
    copy.owners.phase7.push(corePath);
  })), /contradicts its phase contract/);
  for (const [file, source, destination] of [
    [corePath, 'core', 'documentation'],
    ['js/semantics/compat/index.js', 'semantic-compatibility', 'phase7'],
    ['js/knowledge/index.js', 'binary-apple-recognition', 'phase7'],
    [phase8Path, 'phase8', 'integration'],
  ]) {
    assert.throws(() => validateScpaManifest(mutate((copy) => {
      copy.owners[source] = copy.owners[source].filter((item) => item !== file);
      copy.owners[destination].push(file);
    })), /owner responsibility mismatch/);
  }
  assert.throws(() => validateScpaManifest(mutate((copy) => {
    delete copy.ownerResponsibilities['semantic-compatibility'];
  })), /document every owner responsibility/);
});

test('CLI uses exact Git inventory, including deleted foreign files, before emitting phase paths', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scpa-ownership-'));
  function git(...args) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'ownership-test', GIT_AUTHOR_EMAIL: 'ownership@example.invalid', GIT_COMMITTER_NAME: 'ownership-test', GIT_COMMITTER_EMAIL: 'ownership@example.invalid' } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  const write = (file, body) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), body); };
  const run = (base, head, phase = '7') => {
    const stdout = capture(), stderr = capture();
    const status = runCli(['--branch', branch, '--phase', phase, '--base-sha', base, '--head-sha', head], { root, stdout, stderr });
    return { status, stdout: stdout.text(), stderr: stderr.text() };
  };
  try {
    git('init', '--quiet');
    for (const file of [...subset, 'unregistered-delete.js']) write(file, 'base\n');
    write('unregistered-rename.js', 'distinct foreign ownership source\n');
    git('add', '.'); git('commit', '--quiet', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    for (const file of subset) write(file, 'candidate\n');
    git('add', '.'); git('commit', '--quiet', '-m', 'registered candidate');
    const goodHead = git('rev-parse', 'HEAD');
    for (const [phase, expected] of [['7', phase7Path], ['8', phase8Path]]) {
      const result = run(base, goodHead, phase);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [expected]);
    }
    git('rm', '--quiet', 'unregistered-delete.js'); git('commit', '--quiet', '-m', 'unregistered deletion');
    const rejected = run(base, git('rev-parse', 'HEAD'));
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stdout, '', 'no subset may escape before full-inventory validation');
    assert.match(rejected.stderr, /unregistered-delete\.js/);
    assert.equal(run('HEAD~1', goodHead).status, 1, 'symbolic references are not exact proof identity');
    assert.equal(run(base, goodHead, '07').status, 1);
    git('checkout', '--quiet', '--detach', goodHead);
    git('mv', 'unregistered-rename.js', 'js/core/identity/structured.js');
    git('commit', '--quiet', '-m', 'foreign source renamed to registered destination');
    const renameHead = git('rev-parse', 'HEAD');
    assert.match(git('diff', '--name-status', '--find-renames', goodHead, renameHead), /R100\s+unregistered-rename\.js/);
    for (const phase of ['7', '8']) {
      const renamed = run(base, renameHead, phase);
      assert.equal(renamed.status, 1);
      assert.equal(renamed.stdout, '');
      assert.match(renamed.stderr, /unregistered-rename\.js/, 'rename source deletion must remain in the complete inventory');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the shared lane and its GitHub fallback route through whole-inventory validation and preserve the old negative controls', () => {
  for (const phase of [7, 8]) {
    const github = fs.readFileSync(path.join(ROOT, `.github/workflows/phase${phase}-ownership.yml`), 'utf8');
    for (const via of [LANE, githubWorkflow(phase)]) {
      const trace = ownershipLaneTrace(phase, branch, via);
      const contract = trace.indexOf('node --test tests/ci/scpa-integration-ownership.test.mjs');
      assert.ok(contract >= 0);
      const helper = trace.indexOf(`node tools/validation/scpa-integration-ownership.mjs --branch "${branch}" --phase "${phase}" --base-sha "${BASE}" --head-sha "${HEAD}"`);
      assert.ok(helper > contract);
      const validator = trace.indexOf(`node tools/validation/phase${phase}-ownership.mjs --files-json "PROJECTED"`);
      assert.ok(validator > helper);
      const control = phase === 7 ? 'js/semantics/ir/nodes.js' : 'js/semantics/ssa/build.js';
      assert.ok(trace.indexOf(`node tools/validation/phase${phase}-ownership.mjs --files-json "["${control}"]"`) > validator);
      for (const fail of ['node --test', 'node tools/validation/scpa-integration-ownership.mjs', '"PROJECTED"']) {
        assert.equal(runOwnershipLane(phase, branch, { via, fail }).status, 1, `${fail} must stop the lane`);
      }
    }
    for (const file of ['tools/validation/phase5-ownership.mjs', 'tools/validation/scpa-integration-ownership.mjs', 'tools/validation/phase-ownership/scpa-integration.json', 'tests/ci/scpa-integration-ownership.test.mjs', LANE]) {
      assert.ok(github.includes(`- '${file}'`), `${file} must trigger the manual fallback definition's PR path contract`);
    }
  }
});

test('the ownership lane has no impact shortcut that could skip the registered integration branch', () => {
  // The retired CircleCI jobs could exit 0 on an unmatched path set. A lane run
  // always reaches the whole-inventory gate, even for an empty change.
  for (const phase of [7, 8]) {
    const result = runOwnershipLane(phase, branch, { changed: [] });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.trace, /scpa-integration-ownership\.mjs --branch/);
    assert.match(result.trace, new RegExp(`phase${phase}-ownership\\.mjs --check-manifest`));
    const similar = runOwnershipLane(phase, `${branch}-similar`);
    assert.equal(similar.status, 0, similar.stderr);
    assert.doesNotMatch(similar.trace, /scpa-integration-ownership/, 'a similar branch must not inherit the integration route');
  }
});
