// #10273 (tests/ci/ci-hardening-and-workflows.test.mjs): main can be ahead
// of the daily train. Run 52825188963 failed issue-5109 and userscript sync
// against stale inputs. Reuse files only, never another job's test verdict.
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { needsProjection, sourceFingerprint } from '../validation/generated-train.mjs';
import { ALL_GENERATED_ARTIFACT_PATHS } from '../validation/generated-output-policy.mjs';

const workflow = 'generated-userscript-main-sync.yml';
const matches = (r, repo, sha) => r.event === 'push' && r.head_branch === 'main' &&
  r.head_sha === sha && r.repository?.full_name === repo && r.head_repository?.full_name === repo &&
  r.path === '.github/workflows/' + workflow && Number.isSafeInteger(r.id) && r.id > 0;

export function selectProducer(runs, repo, sha) {
  return runs.find(r => matches(r, repo, sha) && r.status === 'completed' && r.conclusion === 'success');
}

// #10276 (ci-hardening-and-workflows): a docs-only push cancels main
// sync without replacing an older UI run. Rebuild only its exact checkout.
export function cancelledSync(runs, repo, sha) {
  return runs.some(r => matches(r, repo, sha) && r.status === 'completed' && r.conclusion === 'cancelled');
}

const git = (...args) => execFileSync('git', args, { encoding:'utf8' }).trim();

export function installProjection(source, dest, sha, wasmOnly = false) {
  const {baseCommit, trainProjection: marker} = JSON.parse(readFileSync(join(source,'MANIFEST.json'),'utf8'));
  if (baseCommit !== sha.slice(0,12) || marker?.version !== 1 || marker.sourceFingerprint !== sourceFingerprint()) {
    throw Error('Wrong main projection identity');
  }
  const files = ALL_GENERATED_ARTIFACT_PATHS.filter(file => file !== 'MANIFEST.json');
  for (const file of files) {
    if (git('hash-object', '--path='+file, '--', join(source,file)) !== marker.artifactBlobs?.[file]) {
      throw Error('Incorrect main projection blob: '+file);
    }
  }
  for (const file of files) {
    if (!wasmOnly || file === 'wasm/hex_engine.wasm' || file === 'js/core/hex-engine-wasm.js') {
      copyFileSync(join(source,file), join(dest,file));
    }
  }
}

async function prepare(mode) {
  const {GITHUB_REPOSITORY:repo, GITHUB_SHA:sha, GITHUB_REF, GITHUB_EVENT_NAME, RUNNER_TEMP} = process.env;
  if (GITHUB_EVENT_NAME !== 'push' || GITHUB_REF !== 'refs/heads/main' || git('rev-parse','HEAD') !== sha) {
    throw Error('Expected exact main push checkout');
  }
  // #10275 (ci-hardening-and-workflows): the Playwright container has
  // no guaranteed gh CLI. The pinned action transfers the same files.
  if (mode === '--install-ui') {
    installProjection(join(RUNNER_TEMP,'ui-inputs'), process.cwd(), sha, true);
    return;
  }
  if (!needsProjection()) {
    console.log('Merged train already matches source and artifact blobs.');
    return;
  }
  const api = 'repos/'+repo+'/actions/workflows/'+workflow+'/runs?event=push&branch=main&head_sha='+sha;
  const gh = (...args) => execFileSync('gh',args,{encoding:'utf8',timeout:60000,maxBuffer:4*1024*1024});
  for (let attempt=0; attempt<60; ++attempt) {
    const response = await fetch('https://api.github.com/'+api, {
      headers: {authorization:'Bearer '+process.env.GH_TOKEN, accept:'application/vnd.github+json'},
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error('Main sync lookup HTTP '+response.status);
    const runs = (await response.json()).workflow_runs;
    const run = selectProducer(runs,repo,sha);
    if (run) {
      if (mode === '--locate') {
        appendFileSync(process.env.GITHUB_OUTPUT, 'run='+run.id+'\n');
        return;
      }
      const tmp = mkdtempSync(join(RUNNER_TEMP,'main-projection-'));
      try {
        console.log('Reusing verified main sync run '+run.id+' for '+sha);
        gh('run','download',String(run.id),'--repo',repo,'--name','main-inputs-'+sha,'--dir',tmp);
        installProjection(tmp, process.cwd(), sha, mode === '--wasm-only');
        return;
      } finally {
        rmSync(tmp,{recursive:true,force:true});
      }
    }
    if (mode === '--locate' && cancelledSync(runs,repo,sha)) {
      appendFileSync(process.env.GITHUB_OUTPUT, 'rebuild=true\n');
      return;
    }
    if (runs.some(r => matches(r,repo,sha) && r.status === 'completed')) break;
    await delay(15000);
  }
  throw Error('No successful main sync for '+sha);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await prepare(process.argv[2]);
}
