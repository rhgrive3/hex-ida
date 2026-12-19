// Shared helpers for the PR #9993 lane J1 replays.
//
// loadHistorical(commit, relPath) materializes `relPath` exactly as it existed
// at `commit` (via `git show`) into a temporary directory and imports it. Only
// its relative import specifiers are rewritten to absolute file URLs of the
// current checkout, so the historical module runs against the same helpers as
// the live production module. This lets a replay show the pre-fix behaviour of
// the exact base blob next to the live module instead of a synthetic copy.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr9993-j1-'));
process.on('exit', () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ } });

export function gitBlob(rev, relPath) {
  return execFileSync('git', ['rev-parse', `${rev}:${relPath}`], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

export function liveBlob(relPath) {
  return execFileSync('git', ['hash-object', relPath], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

let seq = 0;
// `commit === null` loads the working-tree (live) file through the same path.
// `append` is extra module text (e.g. `export { privateFn as __probe };`) used
// only to reach an unexported production function without copying its body.
export async function loadHistorical(commit, relPath, { append = '' } = {}) {
  const source = commit == null
    ? fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
    : execFileSync('git', ['show', `${commit}:${relPath}`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 << 20 });
  const dir = path.dirname(path.join(repoRoot, relPath));
  const rewrite = (spec) => (spec.startsWith('./') || spec.startsWith('../'))
    ? pathToFileURL(path.resolve(dir, spec)).href
    : spec;
  const rewritten = source
    .replace(/(\bfrom\s*)(['"])(\.{1,2}\/[^'"]+)\2/g, (_m, a, q, s) => `${a}${q}${rewrite(s)}${q}`)
    .replace(/(\bimport\s*)(['"])(\.{1,2}\/[^'"]+)\2/g, (_m, a, q, s) => `${a}${q}${rewrite(s)}${q}`)
    .replace(/(\bimport\(\s*)(['"])(\.{1,2}\/[^'"]+)\2/g, (_m, a, q, s) => `${a}${q}${rewrite(s)}${q}`)
    + (append ? `\n${append}\n` : '');
  const out = path.join(tmpDir, `${seq++}-${commit == null ? 'live' : commit.slice(0, 9)}-${path.basename(relPath)}`.replace(/\.js$/, '.mjs'));
  fs.writeFileSync(out, rewritten);
  return import(pathToFileURL(out).href);
}

export async function loadLive(relPath) {
  return import(pathToFileURL(path.join(repoRoot, relPath)).href);
}

// Runs `fn(mod)` for every labelled module and returns {label: result}.
export function results() {
  const rows = [];
  return {
    rows,
    check(name, fn) {
      try {
        const r = fn();
        rows.push({ name, ok: true, r });
      } catch (error) {
        rows.push({ name, ok: false, error: String(error?.stack || error) });
      }
    },
  };
}

// Batch fork points (verified with `git log --format='%h %p'` on each
// origin/fix/audit-batch-* branch; B4/B9 also match existing ledger evidence).
export const BATCH = Object.freeze({
  4: { base: 'fd1781379', source: '72ed8f6a4' },
  5: { base: '572e8e61e', source: '5d087eddc' },
  6: { base: 'c0c2d426c', source: '2544ec087' },
  7: { base: 'c0c2d426c', source: '6980fb788' },
  8: { base: '7fd4d3082', source: 'bdb70d2b8' },
  9: { base: 'a9730140e', source: 'a38f600c5' },
});
