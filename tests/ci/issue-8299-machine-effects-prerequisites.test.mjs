import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MACHINE_EFFECTS_BASELINE,
  auditMachineEffectsPrerequisites,
  assertMachineEffectsPrerequisites,
} from '../../tools/validation/machine-effects/prerequisites.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function fakeRunner(command, args) {
  if (command === 'git') {
    if (args[0] === 'cat-file') return { status: 0, stdout: '', stderr: '' };
    if (args[0] === 'rev-parse') {
      const spec = args[1];
      const entry = MACHINE_EFFECTS_BASELINE.blobs.find(({ path: ref }) => spec === `${MACHINE_EFFECTS_BASELINE.commit}:${ref}`);
      return { status: entry ? 0 : 1, stdout: entry ? `${entry.sha}\n` : '', stderr: '' };
    }
  }
  const name = path.basename(command);
  const version = name.startsWith('clang') ? 'Debian clang version 18.1.8' : 'Debian LLVM version 18.1.8';
  const targets = /(?:llvm-mc|clang)/.test(name) ? '\nRegistered Targets:\n  aarch64 - AArch64 (little endian)' : '';
  return { status: 0, stdout: `${version}${targets}\n`, stderr: '' };
}

const audit = auditMachineEffectsPrerequisites({ env: {}, runner: fakeRunner });
assert.equal(audit.ok, true);
assert.equal(audit.schemaVersion, 'machine-effects-prerequisites/v1');
assert.deepEqual(audit.tools.map(({ id }) => id), ['llvm-mc', 'clang', 'llvm-objdump', 'llvm-objcopy']);
assert.equal(audit.history.commit, MACHINE_EFFECTS_BASELINE.commit);
assert.deepEqual(audit.history.blobs.map(({ sha }) => sha), MACHINE_EFFECTS_BASELINE.blobs.map(({ sha }) => sha));

assert.throws(() => assertMachineEffectsPrerequisites({
  env: {},
  runner(command, args) {
    if (command === 'git' && args[0] === 'cat-file' && args[2]?.endsWith('^{commit}')) return { status: 1, stdout: '', stderr: 'missing' };
    return fakeRunner(command, args);
  },
}), /missing historical commit 3f3778e5.*git fetch --no-tags origin 3f3778e5/s);

const invariant = fs.readFileSync(path.join(ROOT, '.github/workflows/invariant-gates.yml'), 'utf8');
for (const lane of ['analysis-proof', 'repo-regression']) {
  const start = invariant.indexOf(`name: '${lane}'`);
  assert.notEqual(start, -1, `missing ${lane} lane`);
  const block = invariant.slice(start, invariant.indexOf('\n            },', start) + 15);
  assert.match(block, /frozenToolchain: 'true'/, `${lane} must provision LLVM 18`);
  assert.match(block, /machineEffectsPrereqs: 'true'/, `${lane} must run MachineEffects preflight`);
}
assert.match(invariant, /fetch-depth: 0/);
assert.match(invariant, /filter: blob:none/, 'invariant checkout must keep full history with blob:none');
assert.match(invariant, /runs-on: ubuntu-24\.04/, 'invariant check-shards must pin the runner that ships Clang 18');
assert.match(invariant, /node tools\/validation\/machine-effects\/prerequisites\.mjs/);

for (const workflow of ['stage2-nonphysical-closure.yml', 'stage2-release-validation.yml']) {
  const source = fs.readFileSync(path.join(ROOT, '.github/workflows', workflow), 'utf8');
  assert.match(source, /fetch-depth: 0/, `${workflow} must keep full Git history`);
  assert.match(source, /filter: blob:none/, `${workflow} must keep full history with blob:none`);
  assert.match(source, /runs-on: ubuntu-24\.04/, `${workflow} must pin the runner that ships Clang 18`);
  assert.match(source, /apt-get install -y -qq --no-install-recommends clang-18 lld-18 llvm-18/, `${workflow} must provision LLVM 18`);
  assert.match(source, /node tools\/validation\/machine-effects\/prerequisites\.mjs/, `${workflow} must validate MachineEffects prerequisites`);

  // Run 50511486871 failed at A2. With only npm ci on a clean runner,
  // x86-long64-closure-matrix.test.mjs cannot launch either Playwright engine.
  const closure = workflow === 'stage2-nonphysical-closure.yml';
  const job = closure ? 'exact-nonphysical-closure' : 'final-exact-product';
  const steps = source.split(`\n  ${job}:\n`)[1]?.split(/\n  [\w-]+:\n/)[0] ?? '';
  // #10098: the nested Stage 1 gates need the same CPU limits, and the
  // Phase 7 fixtures must use the LLVM tools validated by this job.
  for (const binding of [
    "HEX_PHASE_TEST_CONCURRENCY: '2'", "HEX_SEMANTIC_V2_TEST_CONCURRENCY: '2'",
    'CLANG: /usr/bin/clang-18', 'CLANGXX: /usr/bin/clang++-18', 'LD_LLD: /usr/bin/ld.lld-18',
  ]) assert.ok(steps.includes(binding), `${job} missing ${binding}`);
  const deps = steps.indexOf('npm ci --no-audit --no-fund');
  const proof = steps.indexOf(closure
    ? 'node tools/validation/stage2/profile-evidence-collector.mjs'
    : 'node tools/validation/stage2/verify.mjs');
  assert.ok(deps >= 0 && proof > deps, `${job} must install locked dependencies before A2`);
  assert.match(steps.slice(deps, proof), /^ +npx --no-install playwright install --with-deps chromium webkit *$/m,
    `${job} needs both browser engines and system libraries before A2`);
}

const runner = fs.readFileSync(path.join(ROOT, 'tests/machine-effects/run.mjs'), 'utf8');
assert.match(runner, /assertMachineEffectsPrerequisites\(\);/);
const a2 = fs.readFileSync(path.join(ROOT, 'tools/validation/machine-effects/a2-denominator.mjs'), 'utf8');
assert.match(a2, /auditMachineEffectsHistory\(\{ cwd: ROOT \}\);/);

console.log('issue #8299 MachineEffects prerequisite contract: PASS');
