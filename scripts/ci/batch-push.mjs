#!/usr/bin/env node
/**
 * Safe Multi-Agent Push Aggregator (Zero-Sleep, Fail-Closed).
 *
 * Allows multiple parallel agents or local worktrees to commit independently to
 * staging branches/refs, then coalesces those commits onto a target PR branch,
 * runs fast local verification gates, checks remote ref drift, and performs a
 * single atomic push — preventing rapid back-to-back pushes that trigger and
 * cancel cascading GitHub Actions runs.
 *
 * Usage:
 *   node scripts/ci/batch-push.mjs --branch <target-branch> --sources <ref1,ref2,...> \
 *     [--remote origin] [--verify-cmd "npm run lint"] [--dry-run] [--json]
 *
 * Security & correctness invariants:
 * - Zero artificial sleep/wait timers (never hides latency by delaying CI).
 * - Never skips CI (no `[skip ci]` / `[ci skip]` trailers permitted).
 * - Fail-closed on dirty working tree, merge/cherry-pick conflict, failed
 *   local preflight verification, or concurrent remote ref movement
 *   (`--force-with-lease` / fast-forward enforcement).
 * - Never drops or reorders commits silently; outputs exact coalesced commit
 *   list and target HEAD SHA.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SKIP_CI_RE = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]|(?:^|\n)\s*skip-checks\s*:\s*true\b/i;

export function validateBatchPushConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('invalid config');
  if (
    typeof cfg.branch !== 'string'
    || !/^[A-Za-z0-9._/-]+$/.test(cfg.branch)
    || cfg.branch.startsWith('-')
    || cfg.branch.startsWith('/')
    || cfg.branch.endsWith('/')
    || cfg.branch.endsWith('.lock')
    || cfg.branch.includes('..')
    || cfg.branch.includes('//')
    || ['main', 'master', 'head'].includes(cfg.branch.toLowerCase())
  ) {
    throw new Error(`refusing invalid or protected target branch: ${cfg.branch}`);
  }
  if (!Array.isArray(cfg.sources) || cfg.sources.length === 0) {
    throw new Error('at least one source ref is required');
  }
  for (const s of cfg.sources) {
    if (typeof s !== 'string' || !/^[A-Za-z0-9._/^~-]+$/.test(s) || s.startsWith('-') || s.includes('..')) {
      throw new Error(`invalid source ref: ${s}`);
    }
  }
  const remote = cfg.remote || 'origin';
  if (!/^[A-Za-z0-9._-]+$/.test(remote) || remote.startsWith('-')) throw new Error(`invalid remote: ${remote}`);
  return {
    branch: cfg.branch,
    sources: [...new Set(cfg.sources)],
    remote,
    verifyCommands: Array.isArray(cfg.verifyCommands) ? cfg.verifyCommands : [],
    dryRun: Boolean(cfg.dryRun),
    repoRoot: cfg.repoRoot || process.cwd(),
  };
}

function git(args, { cwd, env = process.env } = {}) {
  const res = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (res.error) throw res.error;
  return res;
}

function mustGit(args, opts) {
  const res = git(args, opts);
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res.stdout.trim();
}

// Requires Git 2.40+ (merge-tree --merge-base). Do not disguise unsupported
// Git operations as an ordinary content conflict.
function requireReplayGit(repoRoot) {
  const version = mustGit(['--version'], { cwd: repoRoot });
  const match = /^git version (\d+)\.(\d+)/.exec(version);
  if (!match || Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 40)) {
    throw new Error(`batch-push requires Git 2.40 or newer for replay verification; found ${version}`);
  }
}

function replayTree(sourceParent, target, source, opts) {
  const result = git(['merge-tree', '--write-tree', '--no-messages', '--merge-base=' + sourceParent, target, source], opts);
  if (result.status === 1) return null; // content conflict, not proof of incorporation
  if (result.status !== 0) {
    throw new Error(`replay verification failed (Git 2.40+ required, exit ${result.status}): ${(result.stderr || result.stdout || '').trim()}`);
  }
  const tree = result.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error('invalid replay verification tree');
  return tree;
}

// An exact source SHA in a cherry-pick trailer is only a candidate identity.
// Reconstruct the clean three-way replay and compare its complete tree, so a
// forged or edited trailer alone can never silently discard a source commit.
function alreadyReplayed(source, baseRef, repoRoot) {
  const opts = { cwd: repoRoot };
  const marker = `(cherry picked from commit ${source})`;
  const candidates = mustGit(['log', '--format=%H', '--fixed-strings', '--grep=' + marker, baseRef], opts);
  for (const replay of candidates.split('\n').filter(Boolean)) {
    const message = mustGit(['log', '-1', '--format=%B', replay], opts);
    if (!message.split('\n').includes(marker)) continue;
    const sourceParents = mustGit(['rev-list', '--parents', '-n', '1', source], opts).split(' ');
    const replayParents = mustGit(['rev-list', '--parents', '-n', '1', replay], opts).split(' ');
    if (sourceParents.length !== 2 || replayParents.length !== 2) continue;
    const historical = replayTree(sourceParents[1], replayParents[1], source, opts);
    if (historical !== mustGit(['rev-parse', replay + '^{tree}'], opts)) continue;
    // History alone is not proof: the target may have reverted this replay.
    // Skip only if reapplying the source to today's exact target is a no-op.
    const current = replayTree(sourceParents[1], baseRef, source, opts);
    return current === mustGit(['rev-parse', baseRef + '^{tree}'], opts);
  }
  return false;
}

export function collectPendingCommits({ repoRoot, baseRef, sources }) {
  requireReplayGit(repoRoot);
  const seen = new Set();
  const commits = [];
  for (const src of sources) {
    const merges = mustGit(['rev-list', '--merges', `${baseRef}..${src}`], { cwd: repoRoot });
    if (merges) {
      throw new Error(`refusing merge commit(s) in ${src}: ${merges.split('\n')[0]}`);
    }
    const revList = mustGit(['rev-list', '--reverse', `${baseRef}..${src}`], { cwd: repoRoot });
    if (!revList) continue;
    for (const sha of revList.split('\n').filter(Boolean)) {
      if (seen.has(sha)) continue;
      const msg = mustGit(['log', '-1', '--format=%B', sha], { cwd: repoRoot });
      if (SKIP_CI_RE.test(msg)) {
        throw new Error(`refusing commit ${sha}: commit message contains forbidden CI-skip directive`);
      }
      seen.add(sha);
      if (alreadyReplayed(sha, baseRef, repoRoot)) continue;
      commits.push({ sha, source: src, subject: msg.split('\n')[0] || '' });
    }
  }
  return commits;
}

export function runBatchPush(rawConfig) {
  const cfg = validateBatchPushConfig(rawConfig);
  const status = mustGit(['status', '--porcelain'], { cwd: cfg.repoRoot });
  if (status.length > 0) {
    throw new Error('working tree is dirty; commit or stash changes before batch-push');
  }

  // Resolve target base ref (prefer remote tracking ref if present, else local branch)
  const remoteRef = `refs/remotes/${cfg.remote}/${cfg.branch}`;
  const hasRemote = git(['rev-parse', '--verify', '--quiet', remoteRef], { cwd: cfg.repoRoot }).status === 0;
  const baseRef = hasRemote ? remoteRef : cfg.branch;
  const baseSha = mustGit(['rev-parse', baseRef], { cwd: cfg.repoRoot });

  const commits = collectPendingCommits({ repoRoot: cfg.repoRoot, baseRef: baseSha, sources: cfg.sources });
  if (commits.length === 0) {
    return {
      status: 'noop',
      branch: cfg.branch,
      baseSha,
      headSha: baseSha,
      coalescedCommits: [],
      pushed: false,
    };
  }

  // Stage in an isolated temporary worktree so the caller's checkout is never corrupted on conflict.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-batch-push-'));
  let worktreeAdded = false;
  try {
    mustGit(['worktree', 'add', '--detach', tmpDir, baseSha], { cwd: cfg.repoRoot });
    worktreeAdded = true;

    for (const c of commits) {
      const cp = git(['cherry-pick', '-x', c.sha], { cwd: tmpDir });
      if (cp.status !== 0) {
        git(['cherry-pick', '--abort'], { cwd: tmpDir });
        throw new Error(`cherry-pick conflict on ${c.sha} (${c.subject}): ${(cp.stderr || cp.stdout).trim()}`);
      }
    }

    const headSha = mustGit(['rev-parse', 'HEAD'], { cwd: tmpDir });

    for (const cmd of cfg.verifyCommands) {
      const vr = spawnSync(cmd[0], cmd.slice(1), { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' });
      if (vr.error || vr.status !== 0) {
        throw new Error(`preflight verification failed (${cmd.join(' ')}): ${(vr.stderr || vr.stdout || vr.error?.message || '').trim()}`);
      }
    }

    if (!cfg.dryRun) {
      const leaseArg = hasRemote ? `--force-with-lease=refs/heads/${cfg.branch}:${baseSha}` : '--force-with-lease';
      mustGit(['push', leaseArg, cfg.remote, `${headSha}:refs/heads/${cfg.branch}`], { cwd: tmpDir });
    }

    return {
      status: cfg.dryRun ? 'dry-run-ok' : 'pushed',
      branch: cfg.branch,
      baseSha,
      headSha,
      coalescedCommits: commits,
      pushed: !cfg.dryRun,
    };
  } finally {
    if (worktreeAdded) git(['worktree', 'remove', '--force', tmpDir], { cwd: cfg.repoRoot });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = process.argv.slice(2);
  const values = new Map();
  const flags = new Set();
  const verifyCommands = [];
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === '--dry-run' || flag === '--json') {
      if (flags.has(flag)) throw new Error(`duplicate option: ${flag}`);
      flags.add(flag);
      continue;
    }
    if (!['--branch', '--sources', '--remote', '--verify', '--verify-cmd'].includes(flag)) {
      throw new Error(`unknown option: ${flag}`);
    }
    const value = args[++i];
    if (!value || value.startsWith('--') || !value.trim()) throw new Error(`${flag} requires a value`);
    if (flag === '--verify' || flag === '--verify-cmd') {
      verifyCommands.push(value.trim().split(/\s+/));
    } else {
      if (values.has(flag)) throw new Error(`duplicate option: ${flag}`);
      values.set(flag, value);
    }
  }
  const branch = values.get('--branch');
  const sourcesRaw = values.get('--sources') || '';
  const remote = values.get('--remote') || 'origin';
  const dryRun = flags.has('--dry-run');
  const asJson = flags.has('--json');
  const result = runBatchPush({
    branch,
    sources: sourcesRaw.split(',').map((s) => s.trim()).filter(Boolean),
    remote,
    verifyCommands,
    dryRun,
  });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[batch-push] status=${result.status} branch=${result.branch} commits=${result.coalescedCommits.length} head=${result.headSha}`);
  }
}
