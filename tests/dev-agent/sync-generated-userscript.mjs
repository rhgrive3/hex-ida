import assert from 'node:assert/strict';
import '../../tools/validation/generated-train.test.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CANONICAL_GENERATED_OUTPUT_PATHS,
  generatedOutputMode,
  resolveCanonicalGeneratedOutputCommit,
} from '../../tools/validation/generated-output-policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(ROOT, 'scripts/sync-generated-userscript.mjs');
const [TEMPLATE, RELEASE] = CANONICAL_GENERATED_OUTPUT_PATHS;

assert.deepEqual(CANONICAL_GENERATED_OUTPUT_PATHS, [
  'userscript/hex.user.template.js',
  'userscript/release-version.json',
]);

// During active development main-targeting PRs may keep generated output ephemeral;
// release remains the explicit committed generated-output transaction.
assert.equal(resolveCanonicalGeneratedOutputCommit({ eventName: 'push', refName: 'main', changedPaths: [TEMPLATE, RELEASE] }).canCommit, false);
assert.equal(resolveCanonicalGeneratedOutputCommit({ eventName: 'workflow_dispatch', refName: 'main', changedPaths: [RELEASE] }).canCommit, false);
assert.equal(resolveCanonicalGeneratedOutputCommit({ eventName: 'push', refName: 'release', changedPaths: [TEMPLATE] }).canCommit, true);
assert.equal(resolveCanonicalGeneratedOutputCommit({ eventName: 'workflow_dispatch', refName: 'release', changedPaths: [RELEASE] }).canCommit, true);
assert.equal(resolveCanonicalGeneratedOutputCommit({ eventName: 'push', refName: 'release', changedPaths: [TEMPLATE, 'js/app.js'] }).canCommit, false);
assert.equal(resolveCanonicalGeneratedOutputCommit({ eventName: 'push', refName: 'release', changedPaths: [TEMPLATE], deletedPaths: [RELEASE] }).canCommit, false);

assert.equal(generatedOutputMode({ eventName: 'pull_request', headRef: 'fix/a', baseRef: 'main' }), 'ephemeral');
assert.equal(generatedOutputMode({ eventName: 'pull_request', headRef: 'fix/a', baseRef: 'release' }), 'enforce');
assert.equal(generatedOutputMode({ eventName: 'pull_request', headRef: 'fix/a', baseRef: 'develop' }), 'ephemeral');
assert.equal(generatedOutputMode({ eventName: 'pull_request', headRef: 'dev-agent-hardening/integration/a', baseRef: 'develop' }), 'enforce');

const mainSyncWorkflow = fs.readFileSync(path.join(ROOT, '.github/workflows/generated-userscript-main-sync.yml'), 'utf8');
assert.match(mainSyncWorkflow, /^name: Generated userscript main sync$/m);
assert.match(mainSyncWorkflow, /^permissions:\n  contents: read$/m);
assert.doesNotMatch(mainSyncWorkflow, /^permissions:\n  contents: write$/m);
assert.match(mainSyncWorkflow, /persist-credentials: false/);
assert.match(mainSyncWorkflow, /npm run userscript:build/);
assert.match(mainSyncWorkflow, /^\s+npm ci --ignore-scripts --no-audit --no-fund$/m);
assert.match(mainSyncWorkflow, /group: generated-userscript-main-sync-\$\{\{ \(github\.event_name == 'pull_request' && github\.event\.pull_request\.number\) \|\| \(github\.ref == 'refs\/heads\/main' && github\.event_name != 'push' && format\('\{0\}-publish', github\.ref\)\) \|\| \(github\.ref == 'refs\/heads\/main' && github\.ref\) \|\| format\('ineligible-\{0\}', github\.run_id\) \}\}/);
assert.match(mainSyncWorkflow, /generated-train\.mjs plan/);
// CI-TRAIN-DAILY: main pushes keep the `sync` evidence that G-RED-FREEZE needs,
// but only a scheduled or manual run may open a generated PR.
assert.match(mainSyncWorkflow, /^  push:\n    branches: \[main\]\n  schedule:\n    - cron: '\d+ \d+ \* \* \*'/m);
assert.match(mainSyncWorkflow, /^  workflow_dispatch:$/m);
const publishJob = mainSyncWorkflow.slice(mainSyncWorkflow.indexOf('\n  publish:\n'));
assert.match(publishJob, /^    if: github\.ref == 'refs\/heads\/main' && github\.event_name != 'pull_request' && github\.event_name != 'push' && needs\.sync\.outputs\.changed == 'true'$/m);
const syncJobText = mainSyncWorkflow.slice(mainSyncWorkflow.indexOf('\n  sync:\n'), mainSyncWorkflow.indexOf('\n  publish:\n'));
assert.match(syncJobText, /^    if: github\.ref == 'refs\/heads\/main' \|\| github\.event_name == 'pull_request'$/m);
assert.match(mainSyncWorkflow, /generated-train\.mjs stage/);
assert.match(mainSyncWorkflow, /gh pr create --base main --head "\$branch" --label generated-train/);
assert.match(mainSyncWorkflow, /git .*push origin "HEAD:refs\/heads\/\$branch"/);
assert.doesNotMatch(mainSyncWorkflow, /push origin ["']?HEAD:refs\/heads\/main/);
assert.match(mainSyncWorkflow, /secrets\.GENERATED_TRAIN_TOKEN/);
assert.doesNotMatch(mainSyncWorkflow, /sync-generated-userscript\.mjs --rebuild/, 'main workflow must never direct-push generated output');

// Execute the actual YAML run blocks with a fake node executable. A failed
// planner/stager must neither report success nor emit an Actions output.
function workflowRunBlock(id) {
  const step = mainSyncWorkflow.split('\n      - name:').find(s => s.includes('\n        id: ' + id + '\n'));
  assert.ok(step, 'missing workflow step ' + id);
  const lines = step.split('\n');
  const start = lines.indexOf('        run: |');
  assert.ok(start >= 0, 'expected bash run block for ' + id);
  const commands = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('          ')) break;
    commands.push(line.slice(10));
  }
  return commands.join('\n');
}
const stepSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-train-step-'));
try {
  fs.writeFileSync(path.join(stepSandbox, 'node'), [
    '#!/bin/bash',
    'if [[ "$1" == tests/dev-agent/sync-generated-userscript.mjs ]]; then exit 0; fi',
    'printf "%s\\n" "$MOCK_OUTPUT"',
    'exit "$MOCK_STATUS"',
    '',
  ].join('\n'), { mode: 0o755 });
  for (const [id, key] of [['plan', 'build'], ['projection', 'changed']]) {
    for (const [mockStatus, mockOutput, expectedStatus] of [
      ['17', '', 17], ['17', 'true', 17], ['0', 'unexpected', 1],
      ['0', 'true', 0], ['0', 'false', 0],
    ]) {
      const output = path.join(stepSandbox, 'output');
      fs.writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', workflowRunBlock(id)], {
        cwd: ROOT, encoding: 'utf8',
        env: { ...process.env, PATH: stepSandbox + path.delimiter + process.env.PATH,
          EVENT: 'push', GITHUB_OUTPUT: output, MOCK_STATUS: mockStatus, MOCK_OUTPUT: mockOutput },
      });
      assert.equal(result.status, expectedStatus, result.stderr);
      assert.equal(fs.readFileSync(output, 'utf8'), expectedStatus === 0 ? key + '=' + mockOutput + '\n' : '');
    }
  }
} finally {
  fs.rmSync(stepSandbox, { recursive: true, force: true });
}

assert.match(mainSyncWorkflow, /\n  publish:\n    needs: sync\n/);
assert.match(mainSyncWorkflow, /git apply --index --binary/);
assert.match(mainSyncWorkflow, /name: generated-projection-\$\{\{ github.sha \}\}/);
// CI-TRAIN-SUPERSEDE: run the real step against a fake gh/git. An older train is
// closed only after this source's own PR exists, main is unmoved and the old
// source is a proven ancestor.
{
  const closeStep = mainSyncWorkflow.split('\n      - name: ').find((step) => step.startsWith('Close generated PRs superseded'));
  assert.ok(closeStep && mainSyncWorkflow.indexOf('gh pr create') < mainSyncWorkflow.indexOf(closeStep), 'supersede must follow publication');
  const script = closeStep.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const [now, older, unrelated] = ['a', 'b', 'c'].map((digit) => digit.repeat(40));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-train-supersede-'));
  try {
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/bash\nprintf "%s\\trefs/heads/main\\n" "$MOCK_MAIN"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'gh'), [
      '#!/bin/bash',
      'case "$*" in',
      '  "pr list"*) echo "$MOCK_CURRENT" ;;',
      '  *"/pulls?"*) cat "$MOCK_PRS" ;;',
      `  *"/compare/${older}..."*) echo ahead ;;`,
      '  *"/compare/"*) echo diverged ;;',
      '  "pr close"*) echo "$3" >> "$MOCK_CLOSED" ;;',
      '  *) exit 9 ;;',
      'esac',
      '',
    ].join('\n'), { mode: 0o755 });
    const train = (number, sha) => ({ number, state: 'open', base: { ref: 'main' }, labels: [{ name: 'generated-train' }],
      head: { ref: `automation/generated-${sha}`, repo: { full_name: 'o/r' } } });
    fs.writeFileSync(path.join(bin, 'prs'), JSON.stringify([[train(1, older), train(2, unrelated)], [train(3, now)]]));
    for (const [main, current, closed] of [[now, '3', '1\n'], [unrelated, '3', ''], [now, '', '']]) {
      const log = path.join(bin, 'closed');
      fs.writeFileSync(log, '');
      const result = spawnSync('bash', ['-c', script], { cwd: ROOT, encoding: 'utf8', env: { ...process.env,
        PATH: bin + path.delimiter + process.env.PATH, GITHUB_SHA: now, GITHUB_REPOSITORY: 'o/r',
        MOCK_MAIN: main, MOCK_CURRENT: current, MOCK_PRS: path.join(bin, 'prs'), MOCK_CLOSED: log } });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(log, 'utf8'), closed);
    }
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}
const syncJob = mainSyncWorkflow.split('\n  publish:\n')[0];
assert.doesNotMatch(syncJob, /secrets\.GENERATED_TRAIN_TOKEN/);

const readOnlySyncWorkflow = fs.readFileSync(path.join(ROOT, '.github/workflows/generated-sync.yml'), 'utf8');
assert.match(readOnlySyncWorkflow, /^permissions:\n  contents: read$/m);
assert.match(readOnlySyncWorkflow, /steps\.generated-policy\.outputs\.mode == 'enforce'/);
assert.match(readOnlySyncWorkflow, /git ls-files --error-unmatch --[\s\\]+userscript\/hex\.user\.template\.js[\s\\]+userscript\/release-version\.json/);
assert.match(readOnlySyncWorkflow, /git diff --exit-code -- userscript\/hex\.user\.template\.js userscript\/release-version\.json/);
assert.doesNotMatch(readOnlySyncWorkflow, /published by the push-only Generated userscript main sync workflow/);

const autofixWorkflow = fs.readFileSync(path.join(ROOT, '.github/workflows/generated-userscript-autofix.yml'), 'utf8');
assert.match(autofixWorkflow, /^permissions:\n  contents: read$/m);
const autofixPublisher = fs.readFileSync(path.join(ROOT, '.github/workflows/generated-userscript-publish.yml'), 'utf8');
assert.match(autofixPublisher, /^  workflow_run:\n    workflows: \['Generated userscript autofix'\]/m);
assert.match(autofixPublisher, /^    permissions:\n      contents: write$/m);
assert.doesNotMatch(autofixWorkflow, /contents: write|GH_TOKEN:/);
assert.match(autofixWorkflow, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
assert.match(autofixPublisher, /HEAD_REF: \$\{\{ github\.event\.workflow_run\.head_branch \}\}/);
const autofixPushStep = autofixPublisher.split('\n      - name: ').find((step) => step.startsWith('Push canonical outputs\n'));
assert.ok(autofixPushStep, 'autofix must publish via the exact-head push step');
assert.match(autofixPushStep, /^          HEAD_REF: \$\{\{ github\.event\.workflow_run\.head_branch \}\}$/m);
assert.match(autofixPushStep, /^          HEAD_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \}\}$/m);
assert.match(autofixPushStep, /^          bash scripts\/ci\/push-exact-pr-head\.sh "\$HEAD_SHA" "\$HEAD_REF"$/m);
assert.doesNotMatch(autofixPushStep, /\bgit push\b/, 'the workflow must not bypass the exact-head helper');
assert.doesNotMatch(autofixPublisher, /HEAD:refs\/heads\/main/);
assert.match(autofixWorkflow, /tools\/validation\/generated-output-policy\.mjs/);
assert.match(autofixWorkflow, /\.github\/workflows\/generated-userscript-main-sync\.yml/);

function sh(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-usersync-'));
try {
  const origin = path.join(sandbox, 'origin.git');
  const work = path.join(sandbox, 'work');
  sh(sandbox, ['init', '--bare', '--initial-branch=main', 'origin.git']);
  sh(sandbox, ['clone', origin, 'work']);
  fs.mkdirSync(path.join(work, 'userscript'), { recursive: true });
  fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(work, 'tools/validation'), { recursive: true });
  fs.mkdirSync(path.join(work, 'js'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'scripts/sync-generated-userscript.mjs'), path.join(work, 'scripts/sync-generated-userscript.mjs'));
  fs.copyFileSync(path.join(ROOT, 'tools/validation/generated-output-policy.mjs'), path.join(work, 'tools/validation/generated-output-policy.mjs'));
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({
    name: 'fixture',
    scripts: { 'userscript:build': 'node scripts/build-userscript.mjs' },
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(work, 'scripts/build-userscript.mjs'), [
    'import fs from "node:fs";',
    'const next = Number(fs.readFileSync("userscript/hex.user.template.js", "utf8")) + 1;',
    'fs.writeFileSync("userscript/hex.user.template.js", String(next));',
    'fs.writeFileSync("userscript/release-version.json", JSON.stringify({ serial: next }) + "\\n");',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(work, TEMPLATE), '1');
  fs.writeFileSync(path.join(work, RELEASE), '{"serial":1}\n');
  fs.writeFileSync(path.join(work, 'js/app.js'), 'export const answer = 42;\n');
  sh(work, ['add', '-A']);
  sh(work, ['-c', 'user.name=tester', '-c', 'user.email=tester@example.invalid', 'commit', '-m', 'seed']);
  sh(work, ['push', '-u', 'origin', 'HEAD:refs/heads/main']);

  const deletedOutputWork = path.join(sandbox, 'deleted-output');
  sh(sandbox, ['clone', origin, 'deleted-output']);
  sh(deletedOutputWork, ['rm', '--', RELEASE]);
  sh(deletedOutputWork, ['-c', 'user.name=tester', '-c', 'user.email=tester@example.invalid', 'commit', '-m', 'delete canonical output']);
  const rebuildDeletedOutput = spawnSync(process.execPath, ['scripts/build-userscript.mjs'], { cwd: deletedOutputWork, encoding: 'utf8' });
  assert.equal(rebuildDeletedOutput.status, 0, rebuildDeletedOutput.stderr);
  sh(deletedOutputWork, ['restore', '--', TEMPLATE]);
  const legacyExactDiff = spawnSync('git', ['diff', '--exit-code', '--', TEMPLATE, RELEASE], { cwd: deletedOutputWork, encoding: 'utf8' });
  assert.equal(legacyExactDiff.status, 0, 'legacy exact diff must demonstrate the untracked-output blind spot');
  const trackedOutputGuard = spawnSync('git', ['ls-files', '--error-unmatch', '--', TEMPLATE, RELEASE], { cwd: deletedOutputWork, encoding: 'utf8' });
  assert.notEqual(trackedOutputGuard.status, 0, 'recreated-but-untracked canonical output must fail closed');
  assert.match(sh(deletedOutputWork, ['status', '--porcelain', '--untracked-files=all']), /\?\? userscript\/release-version\.json/);

  function runSync(refName, args = []) {
    return spawnSync(process.execPath, ['scripts/sync-generated-userscript.mjs', ...args], {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, npm_config_prefix: '', GITHUB_EVENT_NAME: 'push', GITHUB_REF_NAME: refName },
    });
  }

  const mainSha = sh(origin, ['rev-parse', 'main']);

  // Issue #9192: unknown CLI arguments must fail non-zero before inspecting/mutating state
  for (const badArgs of [['--rebuid'], ['foo'], ['--rebuild', '--typo']]) {
    const badResult = runSync('release', badArgs);
    assert.equal(badResult.status, 1, `unknown CLI args ${JSON.stringify(badArgs)} must exit non-zero`);
    assert.match(badResult.stderr, /unrecognized argument:/, `unknown CLI args ${JSON.stringify(badArgs)} must report unrecognized argument`);
    const badToken = badArgs.find((a) => a !== '--rebuild');
    assert.match(badResult.stderr, new RegExp(badToken), `diagnostic must mention bad token ${badToken}`);
    assert.equal(sh(work, ['status', '--porcelain', '--untracked-files=all']), '', 'bad CLI args must not mutate worktree or trigger build');
  }

  let result = runSync('main', ['--rebuild']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /context not permitted/);
  assert.equal(sh(origin, ['rev-parse', 'main']), mainSha, 'publisher must never advance protected main');
  sh(work, ['restore', '--', TEMPLATE, RELEASE]);

  sh(work, ['switch', '-c', 'release']);
  sh(work, ['push', '-u', 'origin', 'HEAD:refs/heads/release']);
  const releaseSha = sh(origin, ['rev-parse', 'release']);
  result = runSync('release', ['--rebuild']);
  assert.equal(result.status, 0, result.stderr);
  assert.notEqual(sh(origin, ['rev-parse', 'release']), releaseSha, 'explicit release branch may publish canonical output');
  assert.equal(sh(origin, ['show', `release:${TEMPLATE}`]).trim(), '2');

  const missingPushRemote = path.join(sandbox, 'missing-push.git');
  sh(work, ['remote', 'set-url', '--push', 'origin', missingPushRemote]);
  result = runSync('release', ['--rebuild']);
  assert.equal(result.status, 1, 'permanent push failure must fail immediately');
  assert.match(result.stderr, /failed without a remote branch advance/);
  assert.doesNotMatch(result.stdout, /push raced with release/);
  sh(work, ['remote', 'set-url', '--push', 'origin', origin]);
  sh(work, ['fetch', '--no-tags', 'origin', '+refs/heads/release:refs/remotes/origin/release']);
  sh(work, ['reset', '--hard', 'refs/remotes/origin/release']);

  fs.writeFileSync(path.join(work, 'js/app.js'), 'export const answer = 43;\n');
  result = runSync('release', ['--rebuild']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /non-canonical changes present/);
  sh(work, ['restore', '--', 'js/app.js', TEMPLATE, RELEASE]);

  const work2 = path.join(sandbox, 'work2');
  sh(sandbox, ['clone', '--branch', 'release', origin, 'work2']);
  fs.writeFileSync(path.join(work2, 'README.md'), 'late\n');
  sh(work2, ['add', '-A']);
  sh(work2, ['-c', 'user.name=late', '-c', 'user.email=late@example.invalid', 'commit', '-m', 'late release change']);
  sh(work2, ['push', 'origin', 'HEAD:refs/heads/release']);

  result = runSync('release', ['--rebuild']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /release advanced before attempt 1; rebuilding latest remote tip/);
  assert.equal(sh(origin, ['show', 'release:README.md']).trim(), 'late');
  assert.equal(sh(work, ['status', '--porcelain', '--untracked-files=all']), '');
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}

console.log('sync generated userscript protected-main policy: ok');
