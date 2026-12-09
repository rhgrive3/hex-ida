import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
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


test('verified deletion can be skipped when target reuses the path as a directory', () => {
  const {root,work}=setupRepos();
  try {
    git(['checkout','-b','agent/delete','feat/pr'],work);
    git(['rm','base.txt'],work);
    git(['commit','-m','delete file'],work);
    git(['checkout','feat/pr'],work);
    fs.writeFileSync(path.join(work,'target.txt'),'target');
    git(['add','target.txt'],work);
    git(['commit','-m','independent target'],work);
    git(['push','origin','feat/pr'],work);
    const config={repoRoot:work,branch:'feat/pr',sources:['agent/delete']};
    const first=runBatchPush(config);
    git(['fetch','origin'],work);
    git(['reset','--hard',first.headSha],work);
    fs.mkdirSync(path.join(work,'base.txt'));
    fs.writeFileSync(path.join(work,'base.txt','child'),'preserve');
    git(['add','base.txt'],work);
    git(['commit','-m','reuse deleted path'],work);
    git(['push','origin','feat/pr'],work);
    git(['checkout','agent/delete'],work);
    fs.writeFileSync(path.join(work,'later.txt'),'later');
    git(['add','later.txt'],work);
    git(['commit','-m','later source change'],work);
    const later=git(['rev-parse','HEAD'],work);
    const result=runBatchPush({...config,dryRun:true});
    assert.deepEqual(result.coalescedCommits.map(c=>c.sha),[later]);
    assert.equal(git(['show',result.headSha+':base.txt/child'],work),'preserve');
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('batch-push plans against a live remote and does not report stale noop', () => {
  const {root,bare,work}=setupRepos();
  try {
    git(['checkout','-b','agent/live','feat/pr'],work);
    fs.writeFileSync(path.join(work,'feature.txt'),'feature');
    git(['add','feature.txt'],work);
    git(['commit','-m','feature'],work);
    const source=git(['rev-parse','HEAD'],work);
    const config={repoRoot:work,branch:'feat/pr',sources:['agent/live']};
    const first=runBatchPush(config);
    git(['fetch','origin'],work);
    const other=path.join(root,'other');
    git(['clone','--branch','feat/pr',bare,other],root);
    git(['config','user.email','test@example.com'],other);
    git(['config','user.name','Test'],other);
    git(['revert','--no-edit',first.headSha],other);
    git(['push','origin','feat/pr'],other);
    assert.equal(git(['rev-parse','origin/feat/pr'],work),first.headSha);
    const result=runBatchPush({...config,dryRun:true});
    assert.equal(result.status,'dry-run-ok');
    assert.deepEqual(result.coalescedCommits.map(c=>c.sha),[source]);
    assert.equal(git(['show',result.headSha+':feature.txt'],work),'feature');
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('batch-push rejects successful verifiers which mutate tracked files, index or HEAD', () => {
  const {root,work}=setupRepos();
  try {
    git(['checkout','-b','agent/verify','feat/pr'],work);
    fs.writeFileSync(path.join(work,'broken.txt'),'broken');
    git(['add','broken.txt'],work);
    git(['commit','-m','candidate'],work);
    const base=git(['rev-parse','origin/feat/pr'],work);
    const config={repoRoot:work,branch:'feat/pr',sources:['agent/verify']};
    for (const cmd of [
      [process.execPath,'-e','require("fs").writeFileSync("broken.txt","fixed")'],
      ['git','rm','--cached','broken.txt'],
      ['git','reset','--hard','HEAD^'],
      ['git','update-index','--assume-unchanged','broken.txt'],
    ]) {
      assert.throws(()=>runBatchPush({...config,verifyCommands:[cmd]}),/preflight modified/);
      assert.equal(git(['ls-remote','origin','refs/heads/feat/pr'],work).split('\t')[0],base);
    }
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});


test('batch-push explicit pushurl is not rewritten by pushInsteadOf', () => {
  const {root,bare,work}=setupRepos();
  try {
    const mirror=path.join(root,'mirror.git');
    git(['clone','--bare',bare,mirror],root);
    const initial=git(['rev-parse','refs/heads/feat/pr'],bare);
    git(['config','remote.origin.pushurl',bare],work);
    git(['config','url.'+mirror+'.pushInsteadOf',bare],work);
    git(['checkout','-b','agent/explicit','feat/pr'],work);
    fs.writeFileSync(path.join(work,'explicit.txt'),'verified\n');
    git(['add','explicit.txt'],work);
    git(['commit','-m','explicit pushurl control'],work);
    const r=runBatchPush({repoRoot:work,branch:'feat/pr',sources:['agent/explicit']});
    assert.equal(r.status,'pushed');
    assert.equal(git(['rev-parse','refs/heads/feat/pr'],bare),r.headSha);
    assert.equal(git(['rev-parse','refs/heads/feat/pr'],mirror),initial);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});


test('batch-push checks the endpoint in the actual push context before writing', (t) => {
  // Git copies config.worktree when creating a linked worktree. Model the
  // endpoint observations directly instead of depending on copy behavior.
  const repoRoot = path.join(os.tmpdir(), 'hex-batch-push-synthetic-caller');
  const tempWorktree = path.join(os.tmpdir(), 'hex-batch-push-synthetic-worktree');
  const expected = path.join(os.tmpdir(), 'hex-batch-push-synthetic-main.git');
  const alternate = path.join(os.tmpdir(), 'hex-batch-push-synthetic-other.git');
  const branch = 'feat/pr';
  const target = 'refs/heads/' + branch;
  const base = 'a'.repeat(40);
  const source = 'b'.repeat(40);
  const head = 'c'.repeat(40);
  const baseTree = 'd'.repeat(40);
  const stagedTree = 'e'.repeat(40);
  const result = (stdout = '') => ({ status: 0, stdout, stderr: '' });

  for (const actual of [alternate, expected]) {
    const queries = [];
    let ref = base;
    let pushCount = 0;
    let removed = false;
    t.mock.method(fs, 'mkdtempSync', () => tempWorktree);
    t.mock.method(fs, 'rmSync', (dir) => { assert.equal(dir, tempWorktree); });
    t.mock.method(childProcess, 'spawnSync', (exe, args, { cwd }) => {
      assert.equal(exe, 'git');
      const [op, a, b] = args;
      switch (op) {
        case '--version': return result('git version 2.56.1');
        case 'status': return result();
        case 'remote':
          assert.deepEqual(args, ['remote', 'get-url', '--push', '--all', 'origin']);
          assert.ok(cwd === tempWorktree || cwd === repoRoot);
          queries.push(cwd);
          return result(cwd === tempWorktree ? actual : expected);
        case 'ls-remote':
          if (a === '--get-url') return result(b);
          assert.deepEqual(args.slice(1), ['--refs', '--exit-code', expected, target]);
          return result(ref + '\t' + target);
        case 'fetch': return result();
        case 'rev-parse':
          if (a === 'HEAD') return result(head);
          if (a === source + '^') return result(base);
          if (a === base) return result(base);
          if (a === base + '^{tree}') return result(baseTree);
          if (a === 'HEAD^{tree}' || a === head + '^{tree}') return result(stagedTree);
          break;
        case 'rev-list':
          if (a === '--merges') return result();
          if (a === '--reverse') return result(source);
          break;
        case 'log': return result(a === '-1' ? 'local test change' : '');
        case 'merge-tree':
        case 'write-tree': return result(stagedTree);
        case 'ls-files': return result('H local.txt');
        case 'worktree':
          if (a === 'add') return result();
          if (a === 'remove') { removed = true; return result(); }
          break;
        case 'cherry-pick': return result();
        case '-c':
          if (args.includes('commit-tree')) return result(head);
          if (b === 'push') {
            assert.equal(cwd, tempWorktree);
            pushCount++;
            ref = head;
            return result();
          }
          break;
      }
      assert.fail('unexpected mocked subprocess: ' + JSON.stringify(args));
    });
    syncBuiltinESMExports();
    try {
      const run = () => runBatchPush({ repoRoot, branch, sources: ['agent/worktree'] });
      if (actual === expected) {
        assert.equal(run().status, 'pushed');
        assert.equal(pushCount, 1);
        assert.equal(ref, head);
      } else {
        assert.throws(run, /temporary worktree push endpoint differs from verified target/);
        assert.equal(pushCount, 0);
        assert.equal(ref, base);
      }
      assert.deepEqual(queries, [repoRoot, repoRoot, tempWorktree]);
      assert.equal(removed, true);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test('batch-push overrides mirror configuration for only the leased target ref', () => {
  const { root, bare, work } = setupRepos();
  try {
    const initial = git(['rev-parse','HEAD'],work);
    git(['checkout','-b','agent/mirror','feat/pr'],work);
    fs.writeFileSync(path.join(work,'mirror-control.txt'),'new content\n');
    git(['add','mirror-control.txt'],work);
    git(['commit','-m','mirror control'],work);
    git(['checkout','feat/pr'],work);
    git(['config','remote.origin.mirror','true'],work);
    const res = runBatchPush({repoRoot:work,branch:'feat/pr',sources:['agent/mirror']});
    assert.equal(res.status,'pushed');
    assert.equal(git(['rev-parse','refs/heads/feat/pr'],bare),res.headSha);
    assert.equal(git(['rev-parse','refs/heads/main'],bare),initial);
    assert.deepEqual(git(['for-each-ref','--format=%(refname)','refs/heads'],bare).split('\n'),['refs/heads/feat/pr','refs/heads/main']);
    assert.equal(git(['config','--get','remote.origin.mirror'],work),'true');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
