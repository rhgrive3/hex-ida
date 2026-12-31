import { execFileSync } from 'node:child_process';

// REG-GOLDEN-BASE and REG-STRENGTH-BASE (tests/validation/wo2-gates.test.mjs):
// if upstream moves from 10000 to 8000 bytes, the branch still starts at
// 10000. Bind the diff and original evidence to one unambiguous commit.
export function prComparison(cwd, baseRef) {
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: 'pipe',
  });
  // REG-PR-PIN (tests/validation/wo2-gates.test.mjs): after HEAD moves
  // from 8000 to 9500 bytes, both diff and candidate reads must still see
  // the 8000-byte commit. Resolve once and share the immutable object ID.
  const head = git('rev-parse', '--verify', 'HEAD').trim();
  const base = git('merge-base', '--all', '--', baseRef, head).trim();
  // REG-PR-CRISS-CROSS (tests/validation/wo2-gates.test.mjs): merges
  // (A,B) and (B,A) of sibling commits have two best bases. Reject both
  // choices because neither uniquely identifies the pre-change evidence.
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('Expected exactly one merge base');
  return {
    head,
    candidateJson: file => JSON.parse(git('show', head + ':' + file)),
    diff: (options, paths) => git('diff', ...options, base, head, '--', ...paths),
    originalJson: file => JSON.parse(git('show', base + ':' + file)),
    originalText: file => git('show', base + ':' + file),
  };
}
