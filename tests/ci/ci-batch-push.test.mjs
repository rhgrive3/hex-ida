import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runBatchPush, validateBatchPushConfig } from '../../scripts/ci/batch-push.mjs';

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function setupRepos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-batch-push-test-'));
  const bare = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  fs.mkdirSync(bare);
  fs.mkdirSync(work);
  git(['init', '--bare', bare], root);
  git(['init', '-b', 'main', work], root);
  git(['config', 'user.email', 'test@example.com'], work);
  git(['config', 'user.name', 'Test'], work);
  git(['remote', 'add', 'origin', bare], work);
  fs.writeFileSync(path.join(work, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], work);
  git(['commit', '-m', 'init'], work);
  git(['push', '-u', 'origin', 'main'], work);
  git(['checkout', '-b', 'feat/pr'], work);
  git(['push', '-u', 'origin', 'feat/pr'], work);
  return { root, bare, work };
}

test('batch-push refuses protected target branches and invalid configs', () => {
  assert.throws(() => validateBatchPushConfig({ branch: 'main', sources: ['a'] }), /protected/);
  assert.throws(() => validateBatchPushConfig({ branch: 'feat/x', sources: [] }), /at least one/);
});

test('batch-push coalesces parallel agent branches into one atomic push and fails closed on conflicts, skip-ci, and failed verify', () => {
  const { root, work } = setupRepos();
  try {
    // Agent 1 branch
    git(['checkout', '-b', 'agent/a', 'feat/pr'], work);
    fs.writeFileSync(path.join(work, 'a.txt'), 'agent a\n');
    git(['add', 'a.txt'], work);
    git(['commit', '-m', 'agent a change'], work);

    // Agent 2 branch
    git(['checkout', '-b', 'agent/b', 'feat/pr'], work);
    fs.writeFileSync(path.join(work, 'b.txt'), 'agent b\n');
    git(['add', 'b.txt'], work);
    git(['commit', '-m', 'agent b change'], work);

    // Agent 3 branch with forbidden [skip ci]
    git(['checkout', '-b', 'agent/skip', 'feat/pr'], work);
    fs.writeFileSync(path.join(work, 's.txt'), 'skip\n');
    git(['add', 's.txt'], work);
    git(['commit', '-m', 'sneaky [skip ci]'], work);

    git(['checkout', 'feat/pr'], work);

    // Must refuse [skip ci]
    assert.throws(
      () => runBatchPush({ repoRoot: work, branch: 'feat/pr', sources: ['agent/skip'], dryRun: true }),
      /forbidden CI-skip/,
    );

    // Must refuse failed preflight verification without pushing
    assert.throws(
      () => runBatchPush({
        repoRoot: work,
        branch: 'feat/pr',
        sources: ['agent/a', 'agent/b'],
        verifyCommands: [[process.execPath, '-e', 'process.exit(1)']],
      }),
      /preflight verification failed/,
    );

    // Successful atomic coalesced push
    const res = runBatchPush({
      repoRoot: work,
      branch: 'feat/pr',
      sources: ['agent/a', 'agent/b'],
      verifyCommands: [[process.execPath, '-e', 'process.exit(0)']],
    });
    assert.equal(res.status, 'pushed');
    assert.equal(res.pushed, true);
    assert.equal(res.coalescedCommits.length, 2);

    git(['fetch', 'origin'], work);
    assert.equal(git(['rev-parse', 'origin/feat/pr'], work), res.headSha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
