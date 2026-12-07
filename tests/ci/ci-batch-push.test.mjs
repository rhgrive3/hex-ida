import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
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
  assert.throws(() => validateBatchPushConfig({ branch: 'foo/../main', sources: ['a'] }), /protected/);
  assert.throws(() => validateBatchPushConfig({ branch: '--all', sources: ['a'] }), /protected/);
  assert.throws(() => validateBatchPushConfig({ branch: 'feat/x', sources: ['a'], remote: '--delete' }), /invalid remote/);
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

    const repeated = runBatchPush({ repoRoot: work, branch: 'feat/pr', sources: ['agent/a', 'agent/b'] });
    assert.equal(repeated.status, 'noop');
    assert.equal(repeated.headSha, res.headSha);

    git(['checkout', 'agent/b'], work);
    fs.writeFileSync(path.join(work, 'b2.txt'), 'agent b next\n');
    git(['add', 'b2.txt'], work);
    git(['commit', '-m', 'agent b next'], work);
    const nextSha = git(['rev-parse', 'HEAD'], work);
    git(['checkout', 'feat/pr'], work);

    const cli = fileURLToPath(new URL('../../scripts/ci/batch-push.mjs', import.meta.url));
    const args = ['--branch', 'feat/pr', '--sources', 'agent/a,agent/b', '--dry-run'];
    for (const spelling of ['--verify', '--verify-cmd']) {
      const failed = spawnSync(process.execPath, [cli, ...args, spelling, `${process.execPath} -e process.exit(1)`], { cwd: work, encoding: 'utf8' });
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /preflight verification failed/);
    }
    for (const invalid of [['--typo'], ['--verify-cmd'], ['--verify', '   ']]) {
      const failed = spawnSync(process.execPath, [cli, ...args, ...invalid], { cwd: work, encoding: 'utf8' });
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /unknown option|requires a value/);
    }
    const next = runBatchPush({ repoRoot: work, branch: 'feat/pr', sources: ['agent/a', 'agent/b'], dryRun: true });
    assert.equal(next.status, 'dry-run-ok');
    assert.deepEqual(next.coalescedCommits.map(c => c.sha), [nextSha]);
    assert.equal(git(['rev-parse', 'origin/feat/pr'], work), res.headSha);

    // Reverting the prior replay must not make the original source disappear
    // when the same staging branch is submitted with an appended change.
    git(['reset', '--hard', 'origin/feat/pr'], work);
    git(['revert', '--no-edit', res.headSha], work);
    git(['push', 'origin', 'feat/pr'], work);
    const revertedHead = git(['rev-parse', 'origin/feat/pr'], work);
    const originalB = git(['rev-parse', 'agent/b^'], work);
    const reapplied = runBatchPush({ repoRoot: work, branch: 'feat/pr', sources: ['agent/a', 'agent/b'], dryRun: true });
    assert.deepEqual(reapplied.coalescedCommits.map(c => c.sha), [originalB, nextSha]);
    assert.equal(git(['show', reapplied.headSha + ':b.txt'], work), 'agent b');
    assert.equal(git(['show', reapplied.headSha + ':b2.txt'], work), 'agent b next');
    assert.equal(git(['rev-parse', 'origin/feat/pr'], work), revertedHead);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('batch-push preserves the net effect of an ordered replay stack, including source cancellation and target revert', () => {
  for (const finalValue of ['final\n', 'base\n']) {
    const { root, work } = setupRepos();
    try {
      git(['checkout', '-b', 'agent/stack', 'feat/pr'], work);
      const edit = (name, value, message) => {
        fs.writeFileSync(path.join(work, name), value);
        git(['add', name], work);
        git(['commit', '-m', message], work);
        return git(['rev-parse', 'HEAD'], work);
      };
      edit('base.txt', 'intermediate\n', 'stack first');
      const second = edit('base.txt', finalValue, 'stack second');
      git(['checkout', 'feat/pr'], work);
      const config = { repoRoot: work, branch: 'feat/pr', sources: ['agent/stack'] };
      // Ensure at least one replay SHA differs from the original source.
      edit('target-only.txt', 'target\n', 'target independent change');
      git(['push', 'origin', 'feat/pr'], work);
      const first = runBatchPush({...config, verifyCommands:[[process.execPath, '-e', 'process.stdout.write("x".repeat(2*1024*1024))']]});
      assert.equal(first.coalescedCommits.length, 2);
      git(['fetch', 'origin'], work);
      assert.equal(runBatchPush(config).status, 'noop');
      assert.equal(runBatchPush({...config,sources:['agent/stack^','agent/stack']}).status, 'noop');
      git(['checkout', 'agent/stack'], work);
      const third = edit('later.txt', 'later\n', 'stack third');
      git(['checkout', 'feat/pr'], work);
      const appended = runBatchPush({...config, dryRun:true});
      assert.deepEqual(appended.coalescedCommits.map(c => c.sha), [third]);
      assert.equal(git(['show', appended.headSha + ':base.txt'], work), finalValue.trim());
      git(['reset', '--hard', 'origin/feat/pr'], work);
      git(['revert', '--no-edit', first.headSha], work);
      git(['push', 'origin', 'feat/pr'], work);
      const recovered = runBatchPush({...config, dryRun:true});
      assert.deepEqual(recovered.coalescedCommits.map(c => c.sha), [second, third]);
      assert.equal(git(['show', recovered.headSha + ':base.txt'], work), finalValue.trim());
      assert.equal(git(['show', recovered.headSha + ':later.txt'], work), 'later');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
