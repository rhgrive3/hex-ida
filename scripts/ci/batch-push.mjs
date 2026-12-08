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

// A trailer is only a candidate identity. Reconstruct each historical clean
// replay and compare its complete tree before allowing it into a range proof.
function historicalReplays(source, baseRef, opts) {
  const marker = `(cherry picked from commit ${source})`;
  const candidates = mustGit(['log', '--topo-order', '--reverse', '--format=%H', '--fixed-strings', '--grep=' + marker, baseRef], opts);
  const parent = mustGit(['rev-parse', source + '^'], opts);
  return candidates.split('\n').filter(Boolean).filter(replay => {
    const message = mustGit(['log', '-1', '--format=%B', replay], opts);
    if (!message.split('\n').includes(marker)) return false;
    const parents = mustGit(['rev-list', '--parents', '-n', '1', replay], opts).split(' ');
    if (parents.length !== 2) return false;
    return replayTree(parent, parents[1], source, opts) === mustGit(['rev-parse', replay + '^{tree}'], opts);
  });
}

function strictAncestor(ancestor, descendant, opts) {
  if (ancestor === descendant) return false;
  const result = git(['merge-base', '--is-ancestor', ancestor, descendant], opts);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error('replay ancestry verification failed: ' + (result.stderr || result.stdout || 'unknown error'));
}

// Planning uses unreachable Git objects, never updates refs, and models pending
// changes in order. A later no-op proof must see earlier pending changes too.
function virtualCommit(tree, parent, opts) {
  return mustGit(['-c', 'user.name=HEX replay planner', '-c', 'user.email=hex-planner@example.invalid',
    'commit-tree', tree, '-p', parent, '-m', 'virtual replay plan'], opts);
}

// A net-zero multi-commit range is not enough: if a later source change canceled an
// earlier one, a target-side revert can resurrect the intermediate state.
// Reverse every source step from the current tree, then replay forward.
// Each step must really change the tree; the round trip must restore every
// byte of the original target. Conflict or partial reversion is not proof.
function rangeAlreadyPresent(range, start, end, target, opts) {
  const original = mustGit(['rev-parse', target + '^{tree}'], opts);
  let cursor = target;
  for (let i = end - 1; i >= start; i--) {
    const { sha, parent } = range[i];
    const tree = replayTree(sha, cursor, parent, opts);
    if (tree === null || tree === mustGit(['rev-parse', cursor + '^{tree}'], opts)) return false;
    cursor = virtualCommit(tree, cursor, opts);
  }
  for (let i = start; i < end; i++) {
    const { sha, parent } = range[i];
    const tree = replayTree(parent, cursor, sha, opts);
    if (tree === null || tree === mustGit(['rev-parse', cursor + '^{tree}'], opts)) return false;
    cursor = virtualCommit(tree, cursor, opts);
  }
  return mustGit(['rev-parse', cursor + '^{tree}'], opts) === original;
}

export function collectPendingCommits({ repoRoot, baseRef, sources }) {
  requireReplayGit(repoRoot);
  const opts = { cwd: repoRoot };
  const seen = new Set();
  const commits = [];
  const replayCache = new Map();
  const replays = sha => {
    if (!replayCache.has(sha)) replayCache.set(sha, historicalReplays(sha, baseRef, opts));
    return replayCache.get(sha);
  };
  let planned = mustGit(['rev-parse', baseRef], opts);
  // Flatten the ordered, deduplicated inputs before proving ranges, so an
  // ancestor ref and its adjacent descendant ref share the same proof.
  const range = [];
  for (const src of sources) {
    const merges = mustGit(['rev-list', '--merges', `${baseRef}..${src}`], opts);
    if (merges) throw new Error('refusing merge commit(s) in ' + src + ': ' + merges.split('\n')[0]);
    const revList = mustGit(['rev-list', '--reverse', `${baseRef}..${src}`], opts);
    if (!revList) continue;
    for (const sha of revList.split('\n').filter(Boolean)) {
      const msg = mustGit(['log', '-1', '--format=%B', sha], opts);
      if (SKIP_CI_RE.test(msg)) throw new Error('refusing commit ' + sha + ': commit message contains forbidden CI-skip directive');
      if (seen.has(sha)) continue;
      seen.add(sha);
      range.push({ sha, source: src, subject: msg.split('\n')[0] || '', parent: mustGit(['rev-parse', sha + '^'], opts) });
    }
  }
  for (let i = 0; i < range.length;) {
    const first = range[i];
    const currentTree = mustGit(['rev-parse', planned + '^{tree}'], opts);
    // Establish an ordered, contiguous source prefix with verified replay
    // provenance. The target may contain unrelated commits between replays.
    let lastReplay = null;
    let verifiedEnd = i;
    for (let j = i; j < range.length; j++) {
      if (j > i && range[j].parent !== range[j - 1].sha) break;
      const replay = replays(range[j].sha).find(candidate => lastReplay === null || strictAncestor(lastReplay, candidate, opts));
      if (!replay) break;
      lastReplay = replay;
      verifiedEnd = j + 1;
    }
    // Compare the *net* source range, longest first. This preserves
    // superseded intermediate edits and cancellation within the stack.
    // A target-side revert makes the full range non-noop; a still-present
    // prefix may be skipped, and only the remaining commits are replayed.
    let skipEnd = i;
    for (let j = verifiedEnd; j > i; j--) {
      if (replayTree(first.parent, planned, range[j - 1].sha, opts) === currentTree &&
          (j === i + 1 || rangeAlreadyPresent(range, i, j, planned, opts))) {
        skipEnd = j;
        break;
      }
    }
    if (skipEnd > i) { i = skipEnd; continue; }
    const tree = replayTree(first.parent, planned, first.sha, opts);
    if (tree === null) throw new Error('cherry-pick conflict on ' + first.sha + ' (' + first.subject + '): replay planning conflict');
    if (tree === currentTree) throw new Error('unverified empty cherry-pick on ' + first.sha + ': refusing to drop a commit without replay evidence');
    planned = virtualCommit(tree, planned, opts);
    const {parent, ...commit} = first;
    commits.push({...commit, plannedTree:tree});
    i++;
  }
  return commits;
}

// Resolve the actual push endpoint, not a stale remote-tracking ref. Refuse
// multiple push URLs: a lease cannot make independent repositories atomic.
function pushEndpoint(cfg) {
  const urls = mustGit(['remote', 'get-url', '--push', '--all', cfg.remote], {cwd:cfg.repoRoot}).split('\n');
  if (urls.length !== 1 || !urls[0] || urls[0].startsWith('-')) {
    throw new Error('batch-push requires exactly one valid remote push URL');
  }
  // ls-remote/fetch take a URL, so reject any second insteadOf rewrite.
  // A named push below preserves Git's explicit pushurl semantics.
  if (mustGit(['ls-remote','--get-url',urls[0]], {cwd:cfg.repoRoot}) !== urls[0]) {
    throw new Error('resolved push URL would be rewritten for remote verification');
  }
  return urls[0];
}

function liveTarget(cfg, endpoint) {
  const name = 'refs/heads/' + cfg.branch;
  const result = git(['ls-remote', '--refs', '--exit-code', endpoint, name], {cwd:cfg.repoRoot});
  if (result.status === 2 && !result.stdout.trim()) return null;
  if (result.status !== 0) throw new Error('unable to verify live target ref: ' + (result.stderr || result.stdout));
  const fields = result.stdout.trim().split('\t');
  if (fields.length !== 2 || fields[1] !== name || !/^[0-9a-f]{40,64}$/.test(fields[0])) {
    throw new Error('invalid live target ref response');
  }
  return fields[0];
}

function assertVerifiedTree(cwd, headSha) {
  const opts = {cwd};
  if (mustGit(['rev-parse','HEAD'], opts) !== headSha ||
      mustGit(['write-tree'], opts) !== mustGit(['rev-parse',headSha+'^{tree}'],opts) ||
      mustGit(['status','--porcelain','--untracked-files=all','--ignore-submodules=none'],opts)) {
    throw new Error('preflight modified verified HEAD, index, or worktree');
  }
  // Do not let assume-unchanged / skip-worktree hide tracked modifications.
  const flags = mustGit(['ls-files','-v'],opts).split('\n');
  if (flags.some(line => /^[a-zS] /.test(line))) {
    throw new Error('preflight modified tracked-file visibility flags');
  }
}

export function runBatchPush(rawConfig) {
  const cfg = validateBatchPushConfig(rawConfig);
  const status = mustGit(['status', '--porcelain'], { cwd: cfg.repoRoot });
  if (status.length > 0) {
    throw new Error('working tree is dirty; commit or stash changes before batch-push');
  }

  // Dry-run is also online: planning against an unverified offline ref is
  // intentionally unsupported. Fetch the exact advertised commit by SHA.
  const endpoint = pushEndpoint(cfg);
  const remoteSha = liveTarget(cfg, endpoint);
  if (remoteSha) {
    mustGit(['fetch','--no-tags','--no-write-fetch-head',endpoint,remoteSha],{cwd:cfg.repoRoot});
    if (liveTarget(cfg, endpoint) !== remoteSha) throw new Error('remote target moved during fetch');
  }
  const baseSha = mustGit(['rev-parse', remoteSha || 'refs/heads/' + cfg.branch], { cwd: cfg.repoRoot });

  const commits = collectPendingCommits({ repoRoot: cfg.repoRoot, baseRef: baseSha, sources: cfg.sources });
  if (commits.length === 0) {
    if (!remoteSha) throw new Error('target branch is absent remotely; cannot report noop');
    if (pushEndpoint(cfg) !== endpoint || liveTarget(cfg, endpoint) !== remoteSha) throw new Error('remote target moved during noop planning');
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
      if (mustGit(['rev-parse', 'HEAD^{tree}'], {cwd:tmpDir}) !== c.plannedTree) {
        throw new Error(`actual cherry-pick tree differs from verified replay plan for ${c.sha}`);
      }
    }

    const headSha = mustGit(['rev-parse', 'HEAD'], { cwd: tmpDir });

    assertVerifiedTree(tmpDir, headSha);
    for (const cmd of cfg.verifyCommands) {
      assertVerifiedTree(tmpDir, headSha);
      const vr = spawnSync(cmd[0], cmd.slice(1), { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 });
      if (vr.error || vr.status !== 0) {
        throw new Error(`preflight verification failed (${cmd.join(' ')}): ${(vr.stderr || vr.stdout || vr.error?.message || '').trim()}`);
      }
      assertVerifiedTree(tmpDir, headSha);
    }
    assertVerifiedTree(tmpDir, headSha);
    if (pushEndpoint(cfg) !== endpoint || liveTarget(cfg, endpoint) !== remoteSha) throw new Error('remote target moved during verification');

    if (!cfg.dryRun) {
      // Worktree-specific config can differ from the caller's config. Verify
      // the named remote in the actual push context as well, before any write.
      const pushCfg = {...cfg, repoRoot:tmpDir};
      if (pushEndpoint(pushCfg) !== endpoint || liveTarget(pushCfg, endpoint) !== remoteSha) {
        throw new Error('temporary worktree push endpoint differs from verified target');
      }
      const leaseArg = `--force-with-lease=refs/heads/${cfg.branch}:${remoteSha || ''}`;
      mustGit(['-c', `remote.${cfg.remote}.mirror=false`, 'push', '--no-follow-tags', leaseArg, cfg.remote, `${headSha}:refs/heads/${cfg.branch}`], { cwd: tmpDir });
      if (liveTarget(cfg, endpoint) !== headSha) throw new Error('remote target differs after push');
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
