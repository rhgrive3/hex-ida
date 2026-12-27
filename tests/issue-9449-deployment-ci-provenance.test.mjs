import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deploymentCommit, normalizeCommit } from '../scripts/write-deployment-identity.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

function fakeGit({ status = '', head = HEAD, fail = false } = {}) {
  const calls = [];
  const execFileSyncImpl = (command, args) => {
    calls.push({ command, args: [...args] });
    if (fail) throw new Error('git unavailable');
    if (args[0] === 'status') return status;
    if (args[0] === 'rev-parse') return head + '\n';
    throw new Error('unexpected git call');
  };
  return { calls, execFileSyncImpl };
}

test('#9449 clean checkout accepts matching Workers CI commit', () => {
  const git = fakeGit();
  assert.equal(
    deploymentCommit('/repo', { WORKERS_CI_COMMIT_SHA: HEAD }, git),
    HEAD,
  );
  assert.equal(git.calls.length, 2);
  assert.ok(git.calls[0].args.includes(':(exclude)js/userscript/deployment-identity.generated.js'));
});

test('#9449 dirty tracked or untracked state rejects matching CI commit', () => {
  for (const status of [' M worker-entry.js\n', '?? generated-input.js\n']) {
    const git = fakeGit({ status });
    assert.equal(
      deploymentCommit('/repo', { WORKERS_CI_COMMIT_SHA: HEAD }, git),
      null,
    );
    assert.equal(git.calls.length, 1, 'dirty worktree must fail before HEAD attribution');
  }
});

test('#9449 clean checkout rejects CI commit that differs from HEAD', () => {
  const git = fakeGit({ head: HEAD });
  assert.equal(
    deploymentCommit('/repo', { WORKERS_CI_COMMIT_SHA: OTHER }, git),
    null,
  );
});

test('#9449 absent or invalid CI commit keeps clean HEAD fallback', () => {
  const absent = fakeGit();
  assert.equal(deploymentCommit('/repo', {}, absent), HEAD);

  const git = fakeGit();
  assert.equal(
    deploymentCommit('/repo', { WORKERS_CI_COMMIT_SHA: 'not-a-sha' }, git),
    HEAD,
  );
});

test('#9449 dirty checkout without CI commit remains unavailable', () => {
  const git = fakeGit({ status: ' M worker-entry.js\n' });
  assert.equal(deploymentCommit('/repo', {}, git), null);
});

test('#9449 git provenance failure fails closed even with valid CI commit', () => {
  const git = fakeGit({ fail: true });
  assert.equal(
    deploymentCommit('/repo', { WORKERS_CI_COMMIT_SHA: HEAD }, git),
    null,
  );
});

test('#9449 normalizeCommit remains syntax-only and lowercase-normalized', () => {
  assert.equal(normalizeCommit(HEAD.toUpperCase()), HEAD);
  assert.equal(normalizeCommit('xyz'), null);
});

test('#9449 Workers main reruns cannot publish an older build after main moves', async () => {
  const { assertWorkersMain } = await import('../scripts/write-deployment-identity.mjs');
  const env = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', WORKERS_CI_COMMIT_SHA: HEAD };
  let remote = HEAD;
  const git = (command, args) => {
    assert.equal(command, 'git');
    if (args[0] === 'rev-parse') return HEAD + '\n';
    assert.deepEqual(args, ['ls-remote', '--exit-code', 'https://github.com/rhgrive3/hex-ida.git', 'refs/heads/main']);
    return remote + '\trefs/heads/main\n';
  };
  assertWorkersMain(env, { commit: HEAD, runGit: git });
  // main advances while the production launcher prepares its snapshots.
  remote = OTHER;
  assert.throws(() => assertWorkersMain(env, { runGit: git }), /no longer current/);
  assert.throws(() => assertWorkersMain(env, { commit: HEAD, runGit: git }), /no longer current/);
  assert.throws(() => assertWorkersMain(env, { commit: OTHER, runGit: git }), /unverified/);
  assert.throws(() => assertWorkersMain(env, { commit: null, runGit: git }), /unverified/);
  assert.throws(() => assertWorkersMain({ ...env, WORKERS_CI_COMMIT_SHA: '' }, { runGit: git }), /unverified/);
  assert.throws(() => assertWorkersMain(env, { commit: HEAD, runGit: () => '' }), /no longer current/);
  assert.throws(() => assertWorkersMain(env, { commit: HEAD, runGit: () => { throw new Error('offline'); } }), /offline/);
  assertWorkersMain({ ...env, WORKERS_CI_BRANCH: 'preview' }, { runGit: assert.fail });
  assertWorkersMain({}, { runGit: assert.fail });
});

test('#9449 Workers Builds deploy command refuses pre-guard checkouts and stale reruns before npm', {
  skip: process.platform === 'win32',
}, t => {
  const guide = readFileSync(new URL('../docs/GENERATED_TRAIN_AUTOMATION.md', import.meta.url), 'utf8');
  const command = guide.match(/<!-- workers-main-command -->\n```sh\n([^\n]+)\n```/)?.[1];
  assert.ok(command, 'missing Workers Builds deploy command');
  const cwd = mkdtempSync(join(tmpdir(), 'workers-deploy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  writeFileSync(join(cwd, 'git'), `#!/bin/sh
case "$1" in
  rev-parse) echo "$HEAD_SHA" ;;
  ls-remote) [ -n "$REMOTE" ] || exit 2; printf '%s\\trefs/heads/main\\n' "$REMOTE" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(cwd, 'npm'), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
  const run = (overrides = {}) => spawnSync('/bin/sh', ['-c', command], {
    cwd, encoding: 'utf8', env: {
      PATH: cwd, WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', WORKERS_CI_COMMIT_SHA: HEAD,
      HEAD_SHA: HEAD, REMOTE: HEAD, ...overrides,
    },
  });
  const blocked = overrides => {
    const result = run(overrides);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
  };
  blocked({}); // Old source does not have the isolated compiler or in-tree guards.
  writeFileSync(join(cwd, 'scripts/workers-build-wasm.sh'), '# fixture');
  for (const env of [{ REMOTE: OTHER }, { REMOTE: '' }, { HEAD_SHA: OTHER },
    { WORKERS_CI_BRANCH: 'preview' }, { WORKERS_CI: '' }, { WORKERS_CI_COMMIT_SHA: '' }]) blocked(env);
  const current = run();
  assert.equal(current.status, 0, current.stderr);
  assert.equal(current.stdout.trim(), 'run deploy:production');
});
