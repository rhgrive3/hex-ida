import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// REG-WORKSPACE-BENCH-REVISION: a local edit previously measured the new
// code but labeled it as the old HEAD. Observe the checkout itself, not a
// caller's Git index/environment or an enclosing repository's checkout.
export function observeWorkspaceRevision(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = args => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
    '--git-dir', join(root, '.git'), '--work-tree', root, ...args], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8',
  });
  let head = null;
  try {
    const sha = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim();
    if (!/^(?:[\da-f]{40}|[\da-f]{64})$/.test(sha)) return {head, clean: false};
    head = sha;
    if (git(['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'])) return {head, clean:false};
    // git status ignores local edits to assume-unchanged or skip-worktree
    // paths. A status-only check would still attest those edits as HEAD.
    const flags = git(['ls-files', '-v', '-z']);
    return {head, clean: flags.length > 0 && !/(?:^|\0)[a-zS] /.test(flags)};
  } catch { return {head, clean: false}; }
}

export function measuredWorkspaceRevision(start, end) {
  return start.clean && end.clean && start.head === end.head ? start.head : null;
}
