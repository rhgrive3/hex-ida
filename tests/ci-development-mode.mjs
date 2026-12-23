import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
// Run without a paths filter so a newly migrated dependency cannot skip its own check.
import './issue-458-ghidra-trigger.mjs';
import './dev-agent/agent-loop-trigger-coverage.mjs';

const read = (name) => fs.readFileSync(`.github/workflows/${name}`, 'utf8');
const noPr = (name) => assert.doesNotMatch(read(name), /^  pull_request:/m, `${name} must not auto-run on PR synchronization`);

for (const name of [
  'invariant-gates.yml',
  'generated-sync.yml',
  'cross-binary-accuracy.yml',
  'ghidra-differential.yml',
  'universal-platform.yml',
  'ui-regression.yml',
  'codeql-actions.yml',
  'codeql-javascript.yml',
  'phase6-release-validation.yml',
  'phase7-release-validation.yml',
  'phase8-release-validation.yml',
  'phase10-release-validation.yml',
  'phase11-release-validation.yml',
  'phase12-release-validation.yml',
  'phase9-preflight.yml',
  'stage1-release-validation.yml',
  'stage2-release-validation.yml',
  'stage2-nonphysical-closure.yml',
  // Duplicates of pr-fast registry entries; they keep push/dispatch triggers only.
  'migration-guardrails.yml',
  'issue-2528-canonical-claims.yml',
  'ai-eval-contract.yml',
  'agent-loop-resilience.yml',
]) noPr(name);

const fast = read('pr-fast-gate.yml');
// REG-CI-TOOL-TIMEOUTS: run 51142585425 stalled after apt update.
// Package downloads need their own transport limits. CodeQL run
// 51131410300 finished its queries but hit 30 minutes packing the DB.
const commands = fast.replace(/\\\n\s*/g, ' ').split('\n');
for (const tool of ['binaryen', 'lldb-18']) {
  const install = commands.find(line => line.includes('apt-get') && line.includes('install -y') && line.includes(tool)) ?? '';
  for (const option of ['Acquire::Retries=3', 'Acquire::http::Timeout=30', 'Acquire::https::Timeout=30']) {
    assert.ok(install.includes(option), tool + ' install missing ' + option);
  }
}
const codeql = read('codeql-javascript.yml');
assert.ok(Number(codeql.match(/^    timeout-minutes: (\d+)$/m)?.[1]) >= 60, 'allow time for CodeQL bundle upload');
assert.match(fast, /^  pull_request:/m);
assert.match(fast, /^  workflow_dispatch:\n    inputs:\n      sha:/m, 'fast gate manual dispatch must require exact SHA input');
assert.match(fast, /ref: \$\{\{ inputs\.sha \|\| github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
assert.match(fast, /Assert exact target SHA/);
assert.match(fast, /npm run lint/);
assert.match(fast, /npm run module-boundaries:test/);
assert.match(fast, /npm run evidence-writers:test/);
assert.match(fast, /npm run core:test/);

const invariant = read('invariant-gates.yml');
assert.match(invariant, /^  push:\n    branches: \[main\]/m);
assert.match(invariant, /^  workflow_dispatch:\n    inputs:\n      sha:/m, 'full invariant manual dispatch must require exact SHA input');
assert.match(invariant, /ref: \$\{\{ inputs\.sha \|\| github\.sha \}\}/);
assert.match(invariant, /Assert exact target SHA/);

const stage2 = read('stage2-nonphysical-closure.yml');
assert.match(stage2, /^  push:\n    branches: \[main\]/m);
assert.doesNotMatch(stage2, /      - 'js\/\*\*'/, 'Stage 2 closure must not trigger on the whole JS tree');
assert.match(stage2, /      - 'js\/targets\/architecture\/\*\*'/);
assert.match(stage2, /      - 'tests\/stage2\/\*\*'/);

const autofix = read('generated-userscript-autofix.yml');
assert.match(autofix, /github\.event\.pull_request\.base\.ref == 'release'/);
assert.match(autofix, /dev-agent-hardening\/integration\//);
assert.match(autofix, /      - 'package\.json'/);
assert.match(autofix, /      - 'package-lock\.json'/);

const mainSync = read('generated-userscript-main-sync.yml');
assert.match(mainSync, /      - 'package\.json'/);
assert.match(mainSync, /      - 'package-lock\.json'/);

const recovery = read('generated-exact-head-recovery.yml');
assert.doesNotMatch(recovery, /^  workflow_run:/m);
assert.match(recovery, /pr_number:/);
assert.match(recovery, /ref: pr\.base\.ref/);
assert.match(recovery, /inputs: \{ sha: pr\.head\.sha \}/);

const host = read('userscript-host.yml');
assert.match(host, /embed-browser:\n    if: github\.event_name != 'pull_request'/);

// Container jobs run `run:` steps with sh (dash) unless a shell is set, and dash
// rejects bash-only syntax such as `set -o pipefail`.
for (const name of fs.readdirSync(new URL('../.github/workflows/', import.meta.url)).filter((f) => f.endsWith('.yml'))) {
  const text = read(name);
  const jobsAt = text.indexOf('\njobs:\n');
  if (jobsAt < 0) continue;
  const jobs = text.slice(jobsAt).split(/\n(?=  [A-Za-z0-9_-]+:\n)/).slice(1);
  for (const job of jobs) {
    if (!/\n    container:/.test(job) || /\n    defaults:\n      run:\n        shell: bash/.test(job)) continue;
    for (const step of job.split(/\n(?=      - )/).slice(1)) {
      if (/pipefail|<<<|\[\[ /.test(step)) assert.match(step, /\n        shell: bash\n/, `${name}: container step needs shell: bash:\n${step.slice(0, 120)}`);
    }
  }
}


// Exercise the actual workflow shell, not a second implementation of its policy.
const workflow = readFileSync(new URL('../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
const script = workflow.match(/- name: Detect source-only WASM changes at exact head\n[\s\S]*?\n        run: \|\n((?:          [^\n]*\n)+)/)?.[1];
assert.ok(script, 'WASM projection detection step must exist');
const shell = script.replace(/^          /gm, '');

{
  const cwd = mkdtempSync(join(tmpdir(), 'hex-registry-wasm-'));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 }).trim();
  const put = (path, content) => {
    const target = join(cwd, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  const commit = (message) => { git('add', '.'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
  const output = join(cwd, '.git', 'projection-output');
  const detect = (base, target = git('rev-parse', 'HEAD')) => {
    writeFileSync(output, '');
    execFileSync('bash', ['-c', shell], {
      cwd, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, BASE_SHA: base, TARGET_SHA: target, GITHUB_OUTPUT: output },
    });
    return readFileSync(output, 'utf8').trim();
  };
  try {
    git('init', '-q'); git('config', 'user.name', 'Registry fixture'); git('config', 'user.email', 'registry@example.invalid');
    put('tools/validation/generated-output-policy.mjs', readFileSync(new URL('../tools/validation/generated-output-policy.mjs', import.meta.url)));
    put('cpp/engine.cpp', 'old source'); put('wasm/hex_engine.wasm', 'old bytes');
    put('js/core/hex-engine-wasm.js', 'old wrapper');
    const projection = commit('publish source and projection');
    put('docs/guide.md', 'docs only'); commit('docs only');
    assert.equal(detect(projection), 'rebuild=false', 'fresh projection need not rebuild');
    put('cpp/engine.cpp', 'new source'); const staleMain = commit('source-only main merge');
    put('docs/guide.md', 'PR docs'); commit('docs-only PR on stale main');
    assert.equal(detect(staleMain), 'rebuild=true', 'inherited source changes must trigger rebuild');
    assert.equal(detect(projection), 'rebuild=true', 'source changes within PR still trigger rebuild');
    assert.throws(() => detect(staleMain, projection), /Command failed/, 'wrong target SHA is rejected');
    git('checkout', '-q', '--detach', staleMain);
    put('MANIFEST.json', '{}'); commit('manifest-only train');
    assert.equal(detect(staleMain), 'rebuild=false', 'manifest-only train validates committed WASM');
    git('checkout', '-q', '--detach', staleMain);
    put('docs/generated/another.json', '{}'); commit('other generated train output');
    assert.equal(detect(staleMain), 'rebuild=false', 'canonical generated-only docs retain committed projection');
    for (const generatedPath of ['MANIFEST.json', 'docs/generated/another.json', 'wasm/hex_engine.wasm', 'docs/generated/facts.json']) {
      git('checkout', '-q', '--detach', staleMain);
      put('cpp/engine.cpp', 'PR changes native source');
      put(generatedPath, 'PR changes generated output');
      commit('mixed native and generated changes');
      assert.equal(detect(staleMain), 'rebuild=true', `mixed source + ${generatedPath} must rebuild`);
    }
    git('checkout', '-q', '--detach', staleMain);
    put('docs/generated/facts.json', '{}'); commit('live synced facts');
    assert.equal(detect(staleMain), 'rebuild=true', 'live synced facts must not mask stale WASM');
    git('checkout', '-q', '--detach', staleMain);
    put('wasm/hex_engine.wasm', 'new bytes'); put('js/core/hex-engine-wasm.js', 'new wrapper');
    const generated = commit('generated train');
    assert.equal(detect(staleMain), 'rebuild=false', 'generated train tests committed bytes');
    put('docs/guide.md', 'new docs'); commit('docs on fresh main');
    assert.equal(detect(generated), 'rebuild=false', 'fresh inherited projection remains reusable');
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

console.log('CI development mode contract: PASS');
