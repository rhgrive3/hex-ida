// REG-PR-TRAIN-WASM (#10278, ci-hardening-and-workflows.test.mjs).
// A PR may inherit main's exact engine, but never establishes its own
// provenance. Any uncertainty leaves the standalone LLVM build enabled.
import { execFileSync } from 'node:child_process';
import { appendFileSync, lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sourceFingerprint } from '../validation/generated-train.mjs';

export function verifiedEngine(cwd, base) {
  if (!/^[0-9a-f]{40}$/.test(base)) return false;
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  }).trim();
  try {
    const { baseCommit, trainProjection } = JSON.parse(git('show', base + ':MANIFEST.json'));
    if (!/^[a-f0-9]{12}$/.test(baseCommit) || trainProjection?.version !== 1) return false;
    const source = git('rev-parse','--verify',baseCommit + '^{commit}');
    if (!source.startsWith(baseCommit)) return false;
    git('merge-base','--is-ancestor',source,base);
    if (sourceFingerprint(cwd, source) !== trainProjection.sourceFingerprint) return false;
    // Compare against the train's source, not just the PR merge base.
    // A native change on main awaiting publication also invalidates reuse.
    const inputs = ['cpp','third_party','wasm','scripts/build-wasm.mjs',
      'tools/ci/compiler-cache.mjs','tools/ci/wasm-inventory.mjs','tools/ci/toolchains',
      '.github/workflows/toolchain-image.yml', ':(exclude)wasm/hex_engine.wasm'];
    git('diff','--quiet',source,'HEAD','--',...inputs);
    git('diff','--quiet','HEAD','--',...inputs);
    // #10281 (ci-hardening-and-workflows): diff omits new headers,
    // including ignored files, that the local build could include.
    if (git('ls-files','--others','-z','--',...inputs)) return false;
    // Legacy C targets have no train blob IDs. Build if any are present.
    if (readdirSync(join(cwd, 'wasm')).some(p => p.endsWith('.c'))) return false;
    for (const file of ['wasm/hex_engine.wasm','js/core/hex-engine-wasm.js']) {
      const stat = lstatSync(join(cwd,file));
      const blob = trainProjection.artifactBlobs?.[file];
      if (!stat.isFile() || !stat.size || blob !== git('rev-parse',base + ':' + file) ||
          blob !== git('rev-parse','HEAD:' + file) || blob !== git('hash-object','--no-filters',file)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const ready = verifiedEngine(process.cwd(),process.env.BASE_SHA);
  console.log(ready ? 'Verified merged engine inputs and both artifact blobs.' : 'Build engine from this checkout.');
  appendFileSync(process.env.GITHUB_OUTPUT, 'ready=' + ready + '\n');
}
