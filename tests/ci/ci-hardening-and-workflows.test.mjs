import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { compilerCommand } from '../../tools/ci/compiler-cache.mjs';
import { cacheableClangText } from '../../tools/ci/local-quality-cache.mjs';
import { digestRecord, reuseDecision } from '../../tools/ci/cache-contract.mjs';
import { observeProtectedRun } from '../../tools/ci/observe-protected-run.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const H = (c) => c.repeat(64);
const SHA = 'a'.repeat(40);

test('compilerCommand fails closed when HEX_CI_CCACHE=1 lacks explicit absolute CCACHE_DIR', () => {
  assert.throws(
    () => compilerCommand('clang++-18', ['-c', 'a.cpp', '-o', 'a.o'], { HEX_CI_CCACHE: '1' }),
    /explicit absolute CCACHE_DIR/,
  );
  assert.throws(
    () => compilerCommand('clang++-18', ['-c', 'a.cpp', '-o', 'a.o'], { HEX_CI_CCACHE: '1', CCACHE_DIR: 'relative/cache' }),
    /explicit absolute CCACHE_DIR/,
  );
  const ok = compilerCommand('clang++-18', ['-c', 'a.cpp', '-o', 'a.o'], { HEX_CI_CCACHE: '1', CCACHE_DIR: '/tmp/ccache' });
  assert.equal(ok.command, 'ccache');
  assert.equal(ok.env.CCACHE_DIR, '/tmp/ccache');
});

test('cacheableClangText blocks C digraphs, trigraphs, and file macros', () => {
  assert.equal(cacheableClangText('int f(void) { return 42; }'), true);
  assert.equal(cacheableClangText('%:include "/etc/passwd"\nint f(void){return 0;}'), false);
  assert.equal(cacheableClangText('??=include "/etc/passwd"\nint f(void){return 0;}'), false);
  assert.equal(cacheableClangText('const char *p = __FILE__;'), false);
  assert.equal(cacheableClangText('const char *p = __BASE_FILE__;'), false);
  assert.equal(cacheableClangText('%\\\n:include </etc/passwd>\nint f(void){return 0;}'), false);
  assert.equal(cacheableClangText('_P\\\nragma("msg")'), false);
});

test('reuseDecision enforces minWaiverExpiryMs for time-dependent known-failing waivers', () => {
  const evidence = {
    schema: 'hex-ci-evidence-v1',
    policyEpoch: '2026-12',
    check: 'registry pr-fast',
    inputDigest: H('1'),
    toolchainDigest: H('2'),
    policyDigest: H('3'),
    testManifestDigest: H('4'),
    complete: true,
    result: 'PASS',
    resultDigest: H('5'),
    sourceHead: SHA,
    producerRunId: 100,
    producerAttempt: 1,
    expiresAtMs: 5000,
    passedTestIds: ['t1'],
  };
  const verifiedEvidenceDigest = digestRecord(hash, 'verification-receipt', evidence);
  const baseExpected = {
    cacheable: true,
    closedInputs: true,
    policyEpoch: '2026-12',
    check: 'registry pr-fast',
    inputDigest: H('1'),
    toolchainDigest: H('2'),
    policyDigest: H('3'),
    testManifestDigest: H('4'),
    targetHead: 'b'.repeat(40),
    repository: 'rhgrive3/hex-ida',
    workflowIdentity: '.github/workflows/pr-fast-gate.yml@' + SHA,
    validUntilMs: 10000,
    testIds: ['t1'],
  };
  const observedRun = {
    trusted: true,
    revoked: false,
    status: 'completed',
    conclusion: 'success',
    runId: 100,
    attempt: 1,
    headSha: SHA,
    verifiedResultDigest: H('5'),
    verifiedEvidenceDigest,
    repository: 'rhgrive3/hex-ida',
    workflowIdentity: baseExpected.workflowIdentity,
    completedAtMs: 1000,
  };
  assert.equal(reuseDecision({ expected: { ...baseExpected, minWaiverExpiryMs: 6000 }, evidence, observedRun, nowMs: 2000, hash }).reuse, true);
  assert.equal(reuseDecision({ expected: { ...baseExpected, minWaiverExpiryMs: 4000 }, evidence, observedRun, nowMs: 2000, hash }).reuse, false);
  assert.equal(reuseDecision({ expected: { ...baseExpected, minWaiverExpiryMs: 1500 }, evidence, observedRun, nowMs: 2000, hash }).reuse, false);
});

test('observeProtectedRun enforces optional jobName success and attempt time window', async () => {
  const policy = {
    repository: 'rhgrive3/hex-ida',
    repositoryId: 42,
    workflowId: 7,
    workflowPath: '.github/workflows/decompiler-quality.yml',
    workflowBlobSha: SHA,
    artifactName: 'decompiler-quality-report',
    jobName: 'G-RECOMPILE corpus quality gate',
    revokedRunIds: [],
  };
  const receipt = { producerRunId: 500, producerAttempt: 2, artifactId: 900, sourceHead: SHA };
  const makeApi = ({ jobConclusion = 'success', artCreated = '2026-12-07T10:05:00Z' } = {}) => async (p) => {
    if (p.endsWith('/runs/500')) return { id: 500, run_attempt: 2, repository: { id: 42, full_name: policy.repository }, head_repository: { id: 42 }, workflow_id: 7, path: policy.workflowPath, event: 'push', head_branch: 'main', head_sha: SHA, status: 'completed', conclusion: 'success' };
    if (p.endsWith('/attempts/2')) return { id: 500, run_attempt: 2, head_sha: SHA, status: 'completed', conclusion: 'success', run_started_at: '2026-12-07T10:00:00Z', updated_at: '2026-12-07T10:10:00Z' };
    if (p.endsWith('/attempts/2/jobs?per_page=100')) return { total_count: 1, jobs: [{ name: policy.jobName, status: 'completed', conclusion: jobConclusion }] };
    if (p.includes('/contents/')) return { type: 'file', path: policy.workflowPath, sha: SHA };
    if (p.endsWith('/artifacts/900')) return { id: 900, expired: false, name: policy.artifactName, created_at: artCreated, workflow_run: { id: 500, head_sha: SHA }, digest: 'sha256:' + H('9') };
    throw new Error('unexpected ' + p);
  };
  const nowMs = Date.parse('2026-12-07T10:20:00Z');
  assert.ok(await observeProtectedRun({ api: makeApi(), policy, receipt, nowMs }));
  assert.equal(await observeProtectedRun({ api: makeApi({ jobConclusion: 'skipped' }), policy, receipt, nowMs }), null);
  // Artifact created during attempt 1 (before attempt 2 started) must be rejected
  assert.equal(await observeProtectedRun({ api: makeApi({ artCreated: '2026-12-07T09:50:00Z' }), policy, receipt, nowMs }), null);
});

test('HEX-CI-WRITE-ACTION-PINS: audited write jobs use immutable action commits', () => {
  for (const [file, job] of [
    ['phase8-release-validation', 'capture-expanded-baseline'],
    ['pr-fast-gate', 'cross-binary-dispatch'],
  ]) {
    const workflow = fs.readFileSync(new URL(`../../.github/workflows/${file}.yml`, import.meta.url), 'utf8');
    const block = workflow.split(new RegExp(`^  ${job}: *$`, 'm'))[1]?.split(/^  \S/m)[0];
    assert.ok(block, `${file}: ${job} must exist`);
    const refs = [...block.matchAll(/^ +(?:- +)?uses: +["']?([^"'\s#]+)/gm)].map((match) => match[1]);
    assert.ok(refs.length, `${file}: no action references found in ${job}`);
    for (const ref of refs) {
      if (ref.startsWith('./')) continue;
      assert.match(ref, /@[a-f0-9]{40}$/, `${file}: ${job} must pin ${ref}`);
    }
  }
});

test('consolidated CI workflows preserve required checks, shadow separation, and CircleCI main deduplication', () => {
  const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const prFast = read('.github/workflows/pr-fast-gate.yml');
  assert.match(prFast, /^\s{2}fast:/m);
  assert.match(prFast, /^\s{2}registry-wasm:/m, 'one shared exact-head projection is required');
  assert.match(prFast, /needs: registry-wasm/);
  assert.match(prFast, /name: registry-current-source-wasm/);
  assert.match(prFast, /Restore exact-head ephemeral registry projection/);
  assert.match(prFast, /shard:\s*\[1,\s*2,\s*3\]/);
  assert.equal((prFast.match(/node scripts\/build-wasm\.mjs/g) || []).length, 1);

  const shardJob = prFast.split(/^  registry-pr-fast:$/m)[1]?.split(/^  \S/m)[0];
  assert.ok(shardJob, 'the pr-fast registry job must exist');
  assert.match(shardJob, /Restore exact-head ephemeral registry projection[\s\S]*?npm run userscript:build[\s\S]*?test -s \.runtime-build\/runtime-secrets\.js[\s\S]*?test -s \.runtime-build\/standard-runtime\.metafile\.json[\s\S]*?run-registry\.mjs --lane pr-fast --shard/,
    'build userscript prerequisites locally after restoring WASM and require both before the pr-fast registry runs');

  const reg = read('.github/workflows/test-registry.yml');
  const fullJob = read('.github/actions/registry-full/action.yml');
  assert.match(fullJob, /run-registry\.mjs --lane pr-full --shard 1\/1/);
  assert.match(prFast, /^  cancel-in-progress: true$/m);
  for (const workflow of [prFast, reg]) {
    const job = workflow.split(/^  pr-full:$/m)[1]?.split(/^  \S/m)[0];
    assert.ok(job, 'the pr-full registry job must exist');
    assert.match(job, /name: registry pr-full\n[\s\S]*?fetch-depth: 0[\s\S]*?Assert exact target SHA[\s\S]*?uses: \.\/\.github\/actions\/registry-full/);
  }
  assert.match(fullJob, /command -v wasm-opt[\s\S]*?install .*binaryen/);
  assert.match(fullJob, /HEX_CI_WASM_INVENTORY:[\s\S]*?node scripts\/build-wasm\.mjs[\s\S]*?run-registry\.mjs --lane pr-full/,
    'REG-PR-FULL-WASM: source changes must run against rebuilt WASM before the generated train lands');
  const browserJob = reg.split(/^  browser:$/m)[1]?.split(/^  \S/m)[0];
  assert.ok(browserJob, 'the browser registry job must exist');
  assert.match(browserJob, /^        run: npm run userscript:build\n[\s\S]*?^        run: node tools\/validation\/run-registry\.mjs --lane browser\b/m,
    'the sandbox browser test needs the userscript runtime built before the registry runs');

  const cpp = read('.github/workflows/cpp-native-tests.yml');
  assert.match(cpp, /name:\s*Run C\+\+20 native unit tests\b/);
  assert.match(cpp, /if:\s*github\.event_name != 'pull_request'/);
  assert.match(cpp, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);

  const quality = read('.github/workflows/decompiler-quality.yml');
  assert.doesNotMatch(quality, /HEX_CI_MEMO_CLANG:\s*'1'/);
  assert.equal((quality.match(/HEX_CI_QUALITY_PROVENANCE:\s*'1'/g)||[]).length,2);
  assert.doesNotMatch(quality,/gh run download/);
  assert.match(quality,/git worktree add --detach "\$BASE_DIR" "\$BASE_SHA"/);
  assert.match(quality,/--native-bin "\$BASE_BIN"/);
  assert.match(quality,/--native-bin "\$HEAD_BIN"/);
  assert.match(quality, /clang-18/);
  assert.match(quality, /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/);

  const shadow = read('.github/workflows/ci-optimization-shadow.yml');
  assert.doesNotMatch(shadow, /^\s{2}pull_request:/m, 'shadow CI must be separated from normal pull_request runs');

  const circle = read('.circleci/config.yml');
  assert.match(circle, /universal-platform-verify:[\s\S]*?circleci-impact\.sh pr-only/);
  const universal = read('.github/workflows/universal-platform.yml');
  for (const path of ['package-lock.json', '.circleci/config.yml', 'scripts/ci/circleci-impact.sh', 'scripts/ci/lanes/universal-platform-verify.sh', 'package.json', 'js/binary/**']) {
    assert.ok(universal.includes(`      - '${path}'`), `main handoff must cover ${path}`);
  }
  for (const provider of [circle, universal]) assert.match(provider, /bash scripts\/ci\/lanes\/universal-platform-verify\.sh/);
  assert.ok(circle.includes('scripts/ci/lanes/universal-platform-verify\\.sh$|'), 'lane edits must run the CircleCI PR suite');
  assert.ok(!universal.includes("      - 'docs/**'"));
  assert.match(quality, /Restore & warm quality ccache \(main\)\n\s+if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
});

test('native impact detection reports true for early match in a large diff and false only for no match', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/cpp-native-tests.yml', import.meta.url), 'utf8');
  const start = workflow.indexOf('          set -euo pipefail', workflow.indexOf('id: changes'));
  const end = workflow.indexOf('\n\n      - uses:', start);
  assert.ok(start >= 0 && end > start);
  const body = workflow.slice(start, end).replaceAll('${{ github.event_name }}', 'pull_request');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-native-impact-'));
  try {
    const run = (lines, failGrep = false) => {
      const output = path.join(root, 'out');
      const diff = path.join(root, 'diff');
      fs.writeFileSync(output, '');
      fs.writeFileSync(diff, lines);
      const stub = 'git() { case "$1" in rev-parse) echo "$TARGET_SHA";; fetch) return 0;; diff) cat "$DIFF_FILE";; *) return 2;; esac; }\n'
        + (failGrep ? 'grep() { return 2; }\n' : '');
      const result = spawnSync('bash', ['-c', stub + body], { encoding: 'utf8', env: { ...process.env, TARGET_SHA: 'target', BASE_SHA: 'base', GITHUB_OUTPUT: output, DIFF_FILE: diff } });
      return { status: result.status, output: fs.readFileSync(output, 'utf8').trim() };
    };
    const large = Array.from({length: 20000}, (_, i) => 'docs/file-' + i + '.md').join('\0')+'\0';
    assert.deepEqual(run('cpp/src/test.cpp\0' + large), { status: 0, output: 'run=true' });
    assert.deepEqual(run(large), { status: 0, output: 'run=false' });
    assert.deepEqual(run('cpp/新規.cpp\0'), { status: 0, output: 'run=true' });
    assert.deepEqual(run('tools/ci/toolchains/source-identity.sh\0'), { status: 0, output: 'run=true' });
    assert.deepEqual(run('tools.ci.toolchains/source-identity.sh\0'), { status: 0, output: 'run=false' });
    assert.deepEqual(run('cpp/line\nbreak.cpp\0'), { status: 0, output: 'run=true' });
    assert.deepEqual(run('docs/file\ncpp/fake.cpp\0'), { status: 0, output: 'run=false' });
    // With --no-renames a move out of cpp includes both the removed and added paths.
    assert.deepEqual(run('cpp/old.cpp\0docs/new.cpp\0'), { status: 0, output: 'run=true' });
    assert.match(body,/git diff --name-only --no-renames -z/);
    assert.deepEqual(run('cpp/src/test.cpp\0', true), { status: 2, output: '' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('CI-NATIVE-WASM-OUTPUT: only the generated engine binary is dropped from native inputs', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/cpp-native-tests.yml', import.meta.url), 'utf8');
  assert.match(workflow, /      - 'wasm\/\*\*'\n      - '!wasm\/hex_engine\.wasm'/, 'the push exclusion must follow the include');
  const start = workflow.indexOf('          set -euo pipefail', workflow.indexOf('id: changes'));
  const body = workflow.slice(start, workflow.indexOf('\n\n      - uses:', start)).replaceAll('${{ github.event_name }}', 'pull_request');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-native-output-'));
  try {
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const commit = (files) => {
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), text);
      }
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'x');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    git('remote', 'add', 'origin', root);
    const base = commit({ 'wasm/hex_engine.wasm': 'old', 'wasm/scan.c': 'old', 'cpp/a.cpp': 'old' });
    const detect = (files) => {
      git('checkout', '-q', '--detach', base);
      const target = commit(files);
      const output = path.join(root, '.git', 'out');
      fs.writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', body], { cwd: root, encoding: 'utf8', env: { ...process.env, TARGET_SHA: target, BASE_SHA: base, GITHUB_OUTPUT: output } });
      assert.equal(result.status, 0, result.stderr);
      return fs.readFileSync(output, 'utf8').trim();
    };
    assert.equal(detect({ 'wasm/hex_engine.wasm': 'new', 'MANIFEST.json': '{}' }), 'run=false');
    assert.equal(detect({ 'wasm/hex_engine.wasm': 'new', 'cpp/a.cpp': 'new' }), 'run=true');
    assert.equal(detect({ 'wasm/scan.c': 'new' }), 'run=true');
    assert.equal(detect({ 'wasm/other.wasm': 'new' }), 'run=true');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('non-PR CI runs cannot replace pending main checks or manual dispatches', () => {
  for (const file of ['cpp-native-tests','decompiler-quality','test-registry']) {
    const yaml=fs.readFileSync(new URL('../../.github/workflows/'+file+'.yml',import.meta.url),'utf8');
    assert.match(yaml, /group: [^\n]+\$\{\{ github\.event_name \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}/);
  }
});

test('quality CLI syntax oracle rejects non-Clang independently of generic CC', async () => {
  const {selectQualityClang}=await import('../../tools/decompiler/quality/measure.mjs');
  assert.throws(()=>selectQualityClang({CC:'clang-18',HEX_QUALITY_CLANG:process.execPath}), /requires a Clang syntax oracle/);
  assert.throws(()=>selectQualityClang({HEX_QUALITY_CLANG:'/nonexistent/clang'}), /requires a Clang syntax oracle/);
  const yaml=fs.readFileSync(new URL('../../.github/workflows/decompiler-quality.yml',import.meta.url),'utf8');
  const diagnosticStart=yaml.indexOf('- name: Verify changed functions against independent pre-structuring CFG');
  assert.ok(diagnosticStart>=0);
  assert.equal((yaml.slice(0,diagnosticStart).match(/HEX_QUALITY_CLANG: clang-18/g)||[]).length,2);
  assert.equal((yaml.slice(diagnosticStart).match(/HEX_QUALITY_CLANG: clang-18/g)||[]).length,1);
});

test('production image consumers use immutable proof selection and keep host fallback', () => {
  const read = p => fs.readFileSync(new URL('../../'+p,import.meta.url),'utf8');
  for (const name of ['cpp-native-tests','decompiler-quality','pr-fast-gate','cross-binary-accuracy']) {
    const workflow=read('.github/workflows/'+name+'.yml');
    assert.match(workflow,/bash tools\/ci\/toolchains\/select-production\.sh/);
    assert.match(workflow,/bash tools\/ci\/toolchains\/run-in-toolchain\.sh/);
    assert.match(workflow,/env\.HEX_CI_TOOLCHAIN_PROVIDER != 'image'/);
    assert.match(workflow,/env\.HEX_CI_TOOLCHAIN_DIGEST/);
  }
  const pub=read('.github/workflows/toolchain-image.yml');
  assert.match(pub,/prove-wasm\.sh/);
  assert.match(pub,/prove-production\.sh/);
  const publisher = pub.slice(0,pub.indexOf('\n  build-shadow:'));
  assert.match(publisher,/actions\/cache\/save@[a-f0-9]{40}\b/);
  for (const match of pub.matchAll(/uses: (\S+)/g)) assert.match(match[1],/@[a-f0-9]{40}$/);
  assert.ok(pub.indexOf('prove-production.sh')<pub.indexOf('Publish immutable candidate'));
  const push = pub.slice(pub.indexOf('  push:'),pub.indexOf('  pull_request:'));
  const pr = pub.slice(pub.indexOf('  pull_request:'),pub.indexOf('  workflow_dispatch:'));
  assert.match(push,/branches:\n      - main\n/);
  assert.doesNotMatch(push,/ci\/optimize/);
  assert.equal(push.slice(push.indexOf('    paths:')).trim(),pr.slice(pr.indexOf('    paths:')).trim());
  assert.match(publisher,/if: github\.ref == 'refs\/heads\/main' && github\.event_name != 'pull_request'/);
  const shadow=pub.slice(pub.indexOf('\n  build-shadow:'));
  assert.match(shadow,/github\.event\.pull_request\.head\.sha \|\| github\.sha/);
  assert.doesNotMatch(pub,/if: always\(\)/);
  const selector=read('tools/ci/toolchains/select-production.sh');
  assert.match(selector,/attempts\/\$attempt/);
  assert.match(selector,/production-proof\.json/);
  assert.match(selector,/wasm-inventory\.mjs/);
  assert.match(selector,/dpkg-query/);
  assert.match(selector,/sha256sum -c/);
  assert.doesNotMatch(selector,/docker pull[^\n]*:v1/);
  for (const name of ['source-identity','select-production','run-in-toolchain','prove-wasm','prove-production']) {
    const file=new URL('../../tools/ci/toolchains/'+name+'.sh',import.meta.url);
    const r=spawnSync('bash',['-n',file.pathname],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
  }
});

test('production wrapper fallback executes the command, image path rejects mutable tags and isolates runner temp',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-toolchain-wrapper-'));
  const wrapper=new URL('../../tools/ci/toolchains/run-in-toolchain.sh',import.meta.url).pathname;
  try {
    const workspace=path.join(root,'workspace'),temp=path.join(root,'temp'),bin=path.join(root,'bin'),log=path.join(root,'docker.log');
    for(const p of [workspace,temp,bin])fs.mkdirSync(p);
    fs.writeFileSync(path.join(bin,'docker'),'#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$HEX_MOCK_DOCKER_LOG"\n',{mode:0o755});
    const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,GITHUB_WORKSPACE:workspace,RUNNER_TEMP:temp,HEX_MOCK_DOCKER_LOG:log,GH_TOKEN:'must-not-forward'};
    const run=(image,proof='0')=>spawnSync('bash',[wrapper,'bash','-c','printf fallback-ok'],{cwd:workspace,encoding:'utf8',env:{...env,HEX_CI_TOOLCHAIN_IMAGE:image,HEX_CI_TOOLCHAIN_BUILD_PROOF:proof}});
    const host=run('');assert.equal(host.status,0,host.stderr);assert.equal(host.stdout,'fallback-ok');
    assert.equal(run('ghcr.io/rhgrive3/hex-ida-toolchain:v1').status,2);
    assert.equal(run('sha256:'+'a'.repeat(64)).status,2);
    const image='ghcr.io/rhgrive3/hex-ida-toolchain@sha256:'+'b'.repeat(64);
    const result=run(image);assert.equal(result.status,0,result.stderr);
    const args=fs.readFileSync(log,'utf8').trim().split('\n');
    assert.ok(args.includes(image));
    assert.ok(args.includes('none'));assert.ok(args.includes('never'));
    assert.ok(args.includes('type=bind,src='+temp+'/hex-toolchain-work,dst='+temp+'/hex-toolchain-work'));
    assert.ok(!args.some(x=>x.includes('must-not-forward')||x==='GH_TOKEN'||x==='type=bind,src='+temp+',dst='+temp));
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});


test('historical quality dispatch executes the host path without new helpers', () => {
  const yaml=fs.readFileSync(new URL('../../.github/workflows/decompiler-quality.yml',import.meta.url),'utf8');
  const block=name=>{
    const start=yaml.indexOf('        run: |\n',yaml.indexOf('- name: '+name));
    assert.ok(start>=0);
    const end=yaml.indexOf('\n      - ',start);
    return yaml.slice(start+'        run: |\n'.length,end).replace(/^ {10}/gm,'');
  };
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-old-quality-'));
  try {
    const output=path.join(root,'env');
    const env={...process.env,GITHUB_ENV:output,RUNNER_TEMP:root,EVENT_NAME:'workflow_dispatch',TARGET_SHA:'a'.repeat(40),CCACHE_DIR:path.join(root,'cache'),HEX_CI_QUALITY_CACHE_DIR:path.join(root,'local')};
    const selection=spawnSync('bash',['-c',block('Select verified production toolchain')],{cwd:root,env,encoding:'utf8'});
    assert.equal(selection.status,0,selection.stderr);
    const selected=fs.readFileSync(output,'utf8');
    assert.match(selected,/^HEX_CI_TOOLCHAIN_PROVIDER=host$/m);
    assert.match(selected,/^HEX_CI_TOOLCHAIN_DIGEST=host-llvm18$/m);
    const stub='ccache() { :; }\n';
    const body=block('Run native decompiler and clang quality measurement (G-RECOMPILE)').replace(/\$\{\{ steps\.baseline\.outputs\.has_baseline \}\}/g,'false');
    const meter=path.join(root,'tools/decompiler/quality/measure.mjs');
    fs.mkdirSync(path.dirname(meter),{recursive:true});
    const corpusSha256='b'.repeat(64), totalFunctions=2;
    const manifest=path.join(root,'tools/decompiler/corpus/corpus-v1.sha256.json');
    fs.mkdirSync(path.dirname(manifest),{recursive:true});
    fs.writeFileSync(manifest,JSON.stringify({corpusSha256,actualCount:totalFunctions}));
    const report=path.join(root,'reports/wo1-quality/decompiler-quality-report.json');
    const reportFixture=JSON.stringify({schemaVersion:1,commitSha:'a'.repeat(40),corpusSha256,totalFunctions,overall:{total:totalFunctions,statusCounts:{0:1,4:1}}});
    const corpusEntry='export function measureCorpus() {}\n';
    const meterBody=entry=>`import fs from "node:fs";
${corpusEntry}
if(process.argv.includes("--corpus")) {
  console.log(JSON.stringify(process.argv.slice(2)));
  ${entry}
}
`;
    const legacy=meterBody(`fs.writeFileSync(process.argv[process.argv.indexOf("--out")+1], ${JSON.stringify(reportFixture)});`);
    // The workflow commit lives only in the remote object store after a
    // deleted ref; the historical target and its local object database lack it.
    const gitAt=(cwd,...args)=>{
      const result=spawnSync('git',args,{cwd,encoding:'utf8'});
      assert.equal(result.status,0,result.stderr);
      return result.stdout.trim();
    };
    const git=(...args)=>gitAt(root,...args);
    const remote=path.join(root,'remote.git'), source=path.join(root,'workflow-source');
    git('init','-q','--bare',remote);
    fs.mkdirSync(source);
    gitAt(source,'init','-q');
    const corePath=path.join(source,'tools/decompiler/quality/validate-report-core.mjs');
    fs.mkdirSync(path.dirname(corePath),{recursive:true});
    fs.copyFileSync(new URL('../../tools/decompiler/quality/validate-report-core.mjs',import.meta.url),corePath);
    gitAt(source,'add','tools/decompiler/quality/validate-report-core.mjs');
    gitAt(source,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','workflow validator');
    env.WORKFLOW_SHA=gitAt(source,'rev-parse','HEAD');
    gitAt(source,'push',remote,'HEAD:refs/heads/old-workflow');
    gitAt(source,'push',remote,':refs/heads/old-workflow');
    git('init','-q');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','historical target');
    git('remote','add','origin',remote);
    assert.equal(gitAt(remote,'for-each-ref','--format=%(refname)'), '');
    assert.notEqual(spawnSync('git',['cat-file','-e',env.WORKFLOW_SHA+'^{commit}'],{cwd:root}).status,0);
    assert.ok(!fs.existsSync(path.join(root,'tools/decompiler/quality/validate-report-core.mjs')));
    const run=(event='workflow_dispatch')=>spawnSync('bash',['-c',stub+body],{cwd:root,env:{...env,EVENT_NAME:event,HEX_CI_TOOLCHAIN_PROVIDER:'host'},encoding:'utf8'});
    fs.writeFileSync(meter,legacy);
    const old=run();
    assert.equal(old.status,0,old.stderr);
    assert.equal(git('rev-parse','FETCH_HEAD'),env.WORKFLOW_SHA);
    assert.ok(!fs.readdirSync(root).some(name=>name.startsWith('hex-quality-validator.')));
    assert.ok(!fs.existsSync(path.join(root,'tools/decompiler/quality/validate-report-core.mjs')));
    const oldArgs=JSON.parse(old.stdout.trim().split('\n').at(-1));
    assert.ok(!oldArgs.includes('--native-bin'));
    assert.equal(oldArgs[oldArgs.indexOf('--sha')+1],'a'.repeat(40));
    fs.writeFileSync(meter,legacy+'export function compileNativeRunner({outBin}) { if (!outBin) throw Error("missing outBin"); }\n');
    const current=run();
    assert.equal(current.status,0,current.stderr);
    const currentArgs=JSON.parse(current.stdout.trim().split('\n').at(-1));
    assert.equal(currentArgs[currentArgs.indexOf('--native-bin')+1],path.join(root,'hex-toolchain-work/hex-quality-head-runner'));
    // A harmless old CLI exits zero after ignoring corpus flags.
    fs.writeFileSync(meter,'if(process.argv.includes("--corpus")) console.log("golden mode");');
    const preCorpus=run();
    assert.notEqual(preCorpus.status,0);
    assert.match(preCorpus.stderr,/corpus-capable historical meter/);
    // A stale valid report cannot stand in for a new measurement.
    fs.writeFileSync(report,reportFixture);
    fs.writeFileSync(meter,meterBody(''));
    const missing=run();
    assert.notEqual(missing.status,0);
    assert.match(missing.stderr,/report validation failed/);
    assert.ok(!fs.existsSync(report));
    for(const wrong of [
      {commitSha:'c'.repeat(40)}, {corpusSha256:'d'.repeat(64)}, {totalFunctions:1},
    ]) {
      const mismatch=JSON.stringify({...JSON.parse(reportFixture),...wrong});
      fs.writeFileSync(meter,meterBody(`fs.writeFileSync(process.argv[process.argv.indexOf("--out")+1], ${JSON.stringify(mismatch)});`));
      const rejected=run();
      assert.notEqual(rejected.status,0);
      assert.match(rejected.stderr,/requested SHA, corpus hash and complete function count/);
    }
    for(const overall of [undefined, {total:2,statusCounts:{0:1}}, {total:2,statusCounts:{0:1,'-1':1}}]) {
      const incomplete=JSON.stringify({...JSON.parse(reportFixture),overall});
      fs.writeFileSync(meter,meterBody(`fs.writeFileSync(process.argv[process.argv.indexOf("--out")+1], ${JSON.stringify(incomplete)});`));
      const rejected=run();
      assert.notEqual(rejected.status,0);
      assert.match(rejected.stderr,/terminal status for every measured function/);
    }
    fs.writeFileSync(meter,'throw Error("broken import");\n');
    const broken=run();
    assert.notEqual(broken.status,0);
    assert.match(broken.stderr,/broken import/);
    fs.writeFileSync(meter,legacy);
    assert.notEqual(run('push').status,0,'non-dispatch missing export must fail closed');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('production toolchain proof identity changes with either build entry and publication watches both', () => {
  const identity=fs.readFileSync(new URL('../../tools/ci/toolchains/source-identity.sh',import.meta.url),'utf8');
  const pub=fs.readFileSync(new URL('../../.github/workflows/toolchain-image.yml',import.meta.url),'utf8');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-toolchain-identity-'));
  const git=(...args)=>{
    const r=spawnSync('git',args,{cwd:root,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  const digest=()=>{
    const r=spawnSync('bash',['-c',identity],{cwd:root,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    assert.match(r.stdout.trim(),/^[0-9a-f]{64}$/);
    return r.stdout.trim();
  };
  try {
    git('init','-q');
    git('config','user.email','test@example.com');
    git('config','user.name','Test');
    const entries=['scripts/run-cpp-native-tests.mjs','tools/decompiler/quality/measure.mjs','tools/ci/local-quality-cache.mjs','tools/ci/cache-contract.mjs','tools/fetch-large-fixtures.mjs','tests/large-fixtures.json'];
    for(const entry of entries){
      assert.ok(pub.includes("      - '"+entry+"'"));
      fs.mkdirSync(path.dirname(path.join(root,entry)),{recursive:true});
      fs.writeFileSync(path.join(root,entry),'original\n');
    }
    git('add','.');git('commit','-qm','initial');
    const original=digest();
    for(const entry of entries){
      fs.appendFileSync(path.join(root,entry),'changed\n');
      git('add','.');git('commit','-qm','change contract');
      assert.notEqual(digest(),original);
      git('reset','--hard','HEAD^');
      assert.equal(digest(),original);
    }
    fs.writeFileSync(path.join(root,'unrelated.txt'),'control');
    git('add','.');git('commit','-qm','unrelated');
    assert.equal(digest(),original);
    const selector=fs.readFileSync(new URL('../../tools/ci/toolchains/select-production.sh',import.meta.url),'utf8');
    assert.match(selector,/\[\[ "\$actual_identity" == "\$identity" \]\] \|\| continue/);
    assert.match(selector,/fallback 'no successful compatible main publication'/);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});


test('quality canonical artifact requires successful measurement and validated function outputs (EP-015)', () => {
  const yaml = fs.readFileSync(new URL('../../.github/workflows/decompiler-quality.yml', import.meta.url), 'utf8');
  const upload = yaml.slice(yaml.indexOf('- name: Upload G-RECOMPILE quality report artifact'));
  assert.match(upload, /if: success\(\)/);
  assert.doesNotMatch(upload, /if: always\(\)/);
  assert.match(yaml, /validate-report\.mjs "\$BASE_REPORT" "\$BASE_SHA" tools\/decompiler\/corpus\/corpus-v1\.sha256\.json reports\/wo1-quality\/baseline\/function-output\.json/);
  assert.match(yaml, /validate-report\.mjs "\$HEAD_REPORT" "\$TARGET_SHA" tools\/decompiler\/corpus\/corpus-v1\.sha256\.json reports\/wo1-quality\/function-output\.json/);
});

test('toolchain snapshot fallback is bounded, explicit snapshots stay strict, and partial evidence is discarded', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-snapshot-fallback-'));
  try {
    const script=path.join(dir,'build-with-snapshot-fallback.sh');
    fs.copyFileSync(new URL('../../tools/ci/toolchains/build-with-snapshot-fallback.sh',import.meta.url),script);
    const mock=[
      '#!/usr/bin/env bash',
      'set -eu',
      'printf "%s\\n" "$2" >> "$CALLS"',
      'case "$SCENARIO" in',
      ' transient) if [[ $(wc -l < "$CALLS") == 1 ]]; then echo "E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/$2/pool/pkg.deb  503 Service Unavailable"; touch "$1/partial"; exit 75; fi;;',
      ' invalid) echo "signature verification failed"; exit 1;;',
      ' both) echo "E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/$2/pool/pkg.deb  503 Service Unavailable"; exit 75;;',
      ' third) if [[ $(wc -l < "$CALLS") -lt 3 ]]; then echo "E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/$2/pool/pkg.deb  503 Service Unavailable"; exit 75; fi;;',
      ' mixed) echo "E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/$2/pool/pkg.deb  503 Service Unavailable"; echo "Hash Sum mismatch"; exit 100;;',
      ' mixed404) echo "E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/$2/pool/pkg.deb  503 Service Unavailable"; echo "E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/$2/pool/other.deb  404 Not Found"; exit 100;;',
      ' unsigned503) if [[ $(wc -l < "$CALLS") == 1 ]]; then echo "E: Failed to fetch https://snapshot.ubuntu.com/ubuntu/$2/dists/noble/InRelease  503 Service Unavailable"; printf "E: The repository \\047https://snapshot.ubuntu.com/ubuntu/%s noble InRelease\\047 is not signed.\\n" "$2"; exit 75; fi;;',
      ' wrong) printf "snapshot=20000101T000000Z\\n" > "$1/image-lock.txt"; exit 0;;',
      'esac',
      'printf "snapshot=%s\\n" "$2" > "$1/image-lock.txt"',
    ].join('\n');
    fs.writeFileSync(path.join(dir,'build-shadow.sh'),mock);
    for(const [name,mode,requested,count,pass] of [
      ['fallback','transient','',2,true],
      ['signature','invalid','',1,false],
      ['both-down','both','',3,false],
      ['third-candidate','third','',3,true],
      ['integrity','mixed','',1,false],
      ['mixed-http','mixed404','',1,false],
      ['unsigned-index-fetch','unsigned503','',2,true],
      ['wrong-lock','wrong','',1,false],
      ['explicit','transient','20261208T000000Z',1,false],
    ]) {
      const out=path.join(dir,name),calls=path.join(dir,name+'.calls');
      fs.mkdirSync(out);
      const r=spawnSync('bash',[script,out,requested,'mock'],{encoding:'utf8',env:{...process.env,CALLS:calls,SCENARIO:mode}});
      assert.equal(r.status===0,pass,r.stdout+r.stderr);
      const attempted=fs.readFileSync(calls,'utf8').trim().split('\n');
      assert.equal(attempted.length,count);
      if(pass) {
        assert.notEqual(attempted[0],attempted[1]);
        assert.deepEqual(fs.readdirSync(out),['image-lock.txt']);
        assert.equal(new Set(attempted).size,attempted.length);
        assert.equal(fs.readFileSync(path.join(out,'image-lock.txt'),'utf8'),'snapshot='+attempted.at(-1)+'\n');
      } else assert.deepEqual(fs.readdirSync(out),[]);
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('large fixture transport retries 504 but never accepts wrong content or permanent failure', async () => {
  const {fetchFixture} = await import('../../tools/fetch-large-fixtures.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-fixture-retry-'));
  const bytes=Buffer.from('fixture');
  const fixture={path:'tests/probe',url:'https://example.invalid/pinned',size:bytes.length,
    gitBlobSha1:createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')};
  try {
    for (const [name,statuses,wanted,pass] of [
      ['transient',[504,503,200],3,true],
      ['exhausted',[504,504,504],3,false],
      ['permanent',[404,200],1,false],
      ['hash',[200],1,false],
      ['size',[200],1,false],
      ['network',[-1,200],2,true],
    ]) {
      const targetDir=path.join(root,name); let calls=0; const delays=[];
      const fetchImpl=async (url,opts)=>{
        assert.equal(url,fixture.url); assert.ok(opts.signal instanceof AbortSignal);
        const status=statuses[calls++]; if(status===-1) throw new TypeError('network');
        return new Response(status===200 ? (name==='hash'?'badhash':name==='size'?'short':bytes) : 'error',{status});
      };
      const run=fetchFixture(name,fixture,{targetDir,fetchImpl,delay:async ms=>{delays.push(ms);}});
      if(pass) {
        await run;
        assert.deepEqual(fs.readFileSync(path.join(targetDir,'probe')),bytes);
        await fetchFixture(name,fixture,{targetDir,fetchImpl,delay:async()=>assert.fail('verified cache must not retry')});
      } else {
        await assert.rejects(run);
        assert.deepEqual(fs.readdirSync(targetDir),[]);
      }
      assert.equal(calls,wanted);
      assert.deepEqual(delays,Array.from({length:wanted-1},(_,i)=>1000*(i+1)));
    }
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('snapshot transport classifies only the failed authenticated download stage', () => {
  const script=new URL('../../tools/ci/toolchains/snapshot-apt.sh',import.meta.url).pathname;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-apt-transport-'));
  const snapshot='20261208T000000Z', origin='https://snapshot.ubuntu.com/ubuntu/'+snapshot;
  const bytes=Buffer.from('verified deb');
  const hash=createHash('sha256').update(bytes).digest('hex');
  const fixture=path.join(root,'payload');fs.writeFileSync(fixture,bytes);
  const mock=[
    'set -euo pipefail',
    'source "$SCRIPT"',
    'APT_OPTS=()',
    'apt-get() {',
    '  case " $* " in',
    '    *" --print-uris "*) printf "\\047%s/pool/p.deb\\047 p.deb %s SHA256:%s\\n" "$ORIGIN" "$SIZE" "$HASH";;',
    '    *" --download-only "*) printf "E: Failed to fetch %s/pool/p.deb  503 Service Unavailable\\n" "$ORIGIN";',
    '      if [[ "$CASE" == mixed ]]; then printf "E: Failed to fetch %s/pool/q.deb  404 Not Found\\n" "$ORIGIN"; fi; return 100;;',
    '    *" --no-download "*) cmp "$ARCHIVE/p.deb" "$FIXTURE"; echo installed > "$INSTALL_LOG"; [[ "$CASE" != installfail ]];;',
    '    *) return 99;;',
    '  esac',
    '}',
    'snapshot_download_package() {',
    '  printf "%s\\n" "$1" >> "$MIRROR_LOG"',
    '  case "$CASE" in',
    '    missing) printf "E: Failed to fetch %s  404 Not Found\\n" "$1"; return 100;;',
    '    hash) printf "wrong bytes!" > "$2";;',
    '    size) printf x > "$2";;',
    '    *) cp "$FIXTURE" "$2";;',
    '  esac',
    '}',
    'install_snapshot_packages "$SNAPSHOT" "$ARCHIVE" p=1',
  ].join('\n');
  try {
    for (const [mode,expected,downloads,installed] of [
      ['ok',0,1,true],['missing',75,2,false],['hash',1,1,false],['size',1,1,false],
      ['mixed',1,0,false],['installfail',1,1,true],
    ]) {
      const archive=path.join(root,mode), mirrorLog=archive+'.mirrors', installLog=archive+'.install';
      fs.mkdirSync(path.join(archive,'partial'),{recursive:true});
      const r=spawnSync('bash',['-c',mock],{encoding:'utf8',env:{...process.env,SCRIPT:script,
        SNAPSHOT:snapshot,ORIGIN:origin,CASE:mode,ARCHIVE:archive,SIZE:String(bytes.length),
        HASH:hash,FIXTURE:fixture,MIRROR_LOG:mirrorLog,INSTALL_LOG:installLog}});
      assert.equal(r.status,expected,r.stdout+r.stderr);
      assert.equal(fs.existsSync(mirrorLog)?fs.readFileSync(mirrorLog,'utf8').trim().split('\n').length:0,downloads);
      assert.equal(fs.existsSync(installLog),installed);
      assert.deepEqual(fs.readdirSync(path.join(archive,'partial')),[]);
      if(expected===0) assert.deepEqual(fs.readFileSync(path.join(archive,'p.deb')),bytes);
    }
    const failure='E: Failed to fetch '+origin+'/dists/noble/InRelease  503 Service Unavailable\n';
    const unsigned="E: The repository '"+origin+" noble InRelease' is not signed.\n";
    for(const [log,wanted] of [[failure+unsigned,0],[failure+unsigned.replace(' noble ',' noble-security '),1],
        [failure+'E: GPG error: BADSIG\n',1],[failure+'E: Failed to fetch '+origin+'/pool/q.deb  404 Not Found\n',1]]) {
      const file=path.join(root,'apt.log');fs.writeFileSync(file,log);
      const r=spawnSync('bash',['-c','source "$1"; transient_snapshot_failure "$2" "$3"','_',script,snapshot,file],{encoding:'utf8'});
      assert.equal(r.status,wanted,r.stderr+log);
    }
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('fixture recovery retries interrupted bodies and idle transfers, not invalid bytes', async () => {
  const {fetchFixture}=await import('../../tools/fetch-large-fixtures.mjs');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hex-fixture-body-'));
  const bytes=Buffer.from('fixture');
  const fixture={path:'tests/probe',url:'https://example.invalid/pinned',size:bytes.length,
    gitBlobSha1:createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')};
  try {
    for(const kind of ['disconnect','idle','oversize','slow-progress','total-timeout']) {
      let calls=0; const targetDir=path.join(root,kind);
      const fetchImpl=async()=>{
        ++calls;
        if(calls>1) return new Response(bytes);
        if(kind==='oversize') return new Response(Buffer.concat([bytes,bytes]));
        if(kind==='idle') return new Response(new ReadableStream({start(c){c.enqueue(bytes.subarray(0,2));}}));
        if(kind==='disconnect') return new Response(new ReadableStream({start(c){c.enqueue(bytes.subarray(0,2)); c.error(new TypeError('connection terminated'));}}));
        let i=0;
        return new Response(new ReadableStream({async pull(c){await new Promise(r=>setTimeout(r,40)); if(i===bytes.length){c.close();return;} c.enqueue(bytes.subarray(i,i+1));i++;}},{highWaterMark:0}));
      };
      const run=fetchFixture(kind,fixture,{targetDir,fetchImpl,delay:async()=>{},idleTimeoutMs:['slow-progress','total-timeout'].includes(kind)?160:80,totalTimeoutMs:kind==='total-timeout'?180:120000});
      if(kind==='oversize') {await assert.rejects(run,/size exceeded/);assert.equal(calls,1);assert.deepEqual(fs.readdirSync(targetDir),[]);}
      else {await run;assert.equal(calls,kind==='slow-progress'?1:2);assert.deepEqual(fs.readFileSync(path.join(targetDir,'probe')),bytes);assert.deepEqual(fs.readdirSync(targetDir),['probe']);}
    }
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

test('failed quality evidence is diagnostic-only and never a canonical receipt', () => {
  const yaml = fs.readFileSync(new URL('../../.github/workflows/decompiler-quality.yml', import.meta.url), 'utf8');
  const start = yaml.indexOf('- name: Upload failed comparison diagnostics');
  const end = yaml.indexOf('- name: Upload G-RECOMPILE quality report artifact');
  assert.ok(start >= 0 && end > start);
  const diagnostic = yaml.slice(start, end);
  assert.match(diagnostic, /if:.*failure\(\).*github\.event_name == 'pull_request'/);
  assert.match(diagnostic, /name: decompiler-quality-failure-diagnostics\s*\n/);
  assert.doesNotMatch(diagnostic, /name: decompiler-quality-report\s*\n/);
  assert.match(diagnostic, /reports\/wo1-quality\/baseline\/function-output\.json/);
  assert.match(diagnostic, /reports\/wo1-quality\/function-output\.json/);
  assert.doesNotMatch(diagnostic, /continue-on-error:/);
  assert.match(yaml.slice(end), /if: success\(\)/);
});

test('#10080: workflow images, install checks and Chromium cache use the locked Playwright version', () => {
  const read = name => fs.readFileSync(new URL('../../' + name, import.meta.url), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const packages = JSON.parse(read('package-lock.json')).packages;
  const version = packages['node_modules/playwright'].version;
  assert.equal(pkg.devDependencies.playwright, version);
  for (const file of ['ui-regression', 'userscript-host']) {
    const yaml = read(`.github/workflows/${file}.yml`);
    assert.ok(yaml.includes(`image: mcr.microsoft.com/playwright:v${version}-noble`), file);
    assert.equal(yaml.match(/if\s*\(v\s*!==\s*'([^']+)'/)?.[1], version, file);
    if (file === 'ui-regression') assert.ok(yaml.includes(`-${version}-chromium-`));
  }
  assert.equal(packages[''].engines.node, pkg.engines.node);
  const minimum = range => {
    const match = /^>=(\d+)\.(\d+)\.(\d+)$/.exec(range);
    assert.ok(match, range);
    return match.slice(1).map(Number);
  };
  // #10080: Wrangler 4.173.1 rejects Node 22.12 even though npm can install it.
  const root = minimum(pkg.engines.node);
  for (const name of ['wrangler', 'miniflare', 'undici']) {
    const required = minimum(packages['node_modules/' + name].engines.node);
    const first = root.findIndex((n, i) => n !== required[i]);
    assert.ok(first < 0 || root[first] > required[first], name);
  }
});

test('I-01: every remote workflow uses reference is pinned to a full commit SHA', () => {
  const directory = new URL('../../.github/workflows/', import.meta.url);
  const actions = [];
  for (const file of fs.readdirSync(directory).filter((entry) => /\.ya?ml$/.test(entry))) {
    const source = fs.readFileSync(new URL(file, directory), 'utf8');
    for (const [, ref] of source.matchAll(/^\s*(?:-\s+)?uses:\s*['"]?([^'"#\s]+)['"]?/gm)) {
      if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
      actions.push({ file, ref });
    }
  }
  assert.ok(actions.length > 0, 'must inspect real workflow actions');
  assert.deepEqual(actions.filter(({ ref }) => !/@[0-9a-f]{40}$/.test(ref)), []);
});

test('R2-I-02: generated userscript checks out event SHA before dependency/build work', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/generated-userscript-autofix.yml', import.meta.url), 'utf8');
  assert.match(workflow, /ref:\s*\$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.doesNotMatch(workflow, /^\s+ref:\s*\$\{\{ github\.event\.pull_request\.head\.ref \}\}/m);
  const exactSourceCheck = workflow.indexOf('run: test "$(git rev-parse HEAD)" = "$HEAD_SHA"');
  assert.ok(exactSourceCheck > 0 && exactSourceCheck < workflow.indexOf('- run: npm ci'));
  const publisher = fs.readFileSync(new URL('../../.github/workflows/generated-userscript-publish.yml', import.meta.url), 'utf8');
  assert.match(publisher, /push-exact-pr-head\.sh "\$HEAD_SHA" "\$HEAD_REF"/);
});

test('R2-I-02: exact userscript push advances only its own existing advertised branch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-autofix-local-'));
  const local = path.join(tmp, 'local');
  const remote = path.join(tmp, 'bare');
  const script = new URL('../../scripts/ci/push-exact-pr-head.sh', import.meta.url);
  const branch = 'auto/feature';
  function git(...args) {
    const result = spawnSync('git', args, { cwd: local, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  const push = (sha) => spawnSync('bash', [script.pathname, sha, branch], { cwd: local, encoding: 'utf8' });
  try {
    fs.mkdirSync(local);
    git('init', '--quiet');
    git('config', 'user.name', 'Local fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('init', '--quiet', '--bare', remote);
    git('remote', 'add', 'origin', remote);
    git('commit', '--allow-empty', '--quiet', '-m', 'parent before snapshot');
    const older = git('rev-parse', 'HEAD');
    git('commit', '--allow-empty', '--quiet', '-m', 'exact event snapshot');
    const expected = git('rev-parse', 'HEAD');
    git('push', 'origin', `HEAD:refs/heads/${branch}`);
    git('commit', '--allow-empty', '--quiet', '-m', 'generated outputs');
    const generated = git('rev-parse', 'HEAD');
    assert.equal(push(expected).status, 0);
    assert.equal(git('--git-dir', remote, 'rev-parse', `refs/heads/${branch}`), generated);
    for (const target of [older, generated]) {
      git('--git-dir', remote, 'update-ref', `refs/heads/${branch}`, target);
      assert.notEqual(push(expected).status, 0, 'ref change must not be overwritten or repurposed');
      assert.equal(git('--git-dir', remote, 'rev-parse', `refs/heads/${branch}`), target);
    }
    git('--git-dir', remote, 'update-ref', '-d', `refs/heads/${branch}`);
    assert.notEqual(push(expected).status, 0, 'deleted branches must not be recreated');
    assert.equal(git('ls-remote', 'origin', `refs/heads/${branch}`), '');
    assert.notEqual(push(older).status, 0, 'non-parent expected commit must not be published');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('I-03: known-failing baselines may shed old paths but may not add waivers', async () => {
  const { checkKnownFailingRatchet } = await import('../../tools/validation/test-registry-check.mjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-waiver-ratchet-'));
  const registryPath = 'tests/registry/stub.json';
  const baselinePath = 'tools/validation/known-failing-baseline.json';
  const list = (file, paths) => fs.writeFileSync(path.join(temp, file), JSON.stringify(file === baselinePath
    ? { schemaVersion: 1, remaining: paths }
    : { tests: paths.map((path) => ({ path, knownFailing: { owner: 'test', reason: 'test' } })) }));
  function git(...args) {
    const result = spawnSync('git', args, { cwd: temp, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  try {
    for (const file of [registryPath, baselinePath]) fs.mkdirSync(path.dirname(path.join(temp, file)), { recursive: true });
    git('init', '--quiet');
    git('config', 'user.name', 'Local fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    const a = 'tests/a.mjs';
    const b = 'tests/b.mjs';
    list(registryPath, [a]);
    git('add', registryPath);
    git('commit', '--quiet', '-m', 'existing exception on the base');
    const baseSha = git('rev-parse', 'HEAD');
    const check = () => checkKnownFailingRatchet({ repoRoot: temp, baseSha });
    list(baselinePath, [a]);
    assert.deepEqual(check(), { added: [], stale: [], count: 1 });
    list(registryPath, []);
    assert.deepEqual(check(), { added: [], stale: [a], count: 0 });
    list(baselinePath, []);
    assert.deepEqual(check(), { added: [], stale: [], count: 0 });
    list(registryPath, [b]);
    list(baselinePath, [b]);
    assert.deepEqual(check(), { added: [b], stale: [], count: 1 }, 'editing both files does not escape the base comparison');
    assert.throws(() => checkKnownFailingRatchet({ repoRoot: temp, baseSha: 'not-a-sha' }), /full commit SHA/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('R1-J-02 / I-02: sandbox trigger covers its sources and WO-2 shell takes event inputs by env', () => {
  const sandbox = fs.readFileSync(new URL('../../.github/workflows/sandbox-security.yml', import.meta.url), 'utf8');
  for (const target of ['tests/sandbox-*.test.mjs', 'index.html', 'wrangler.jsonc', 'worker-entry.js', 'js/auth/**', 'js/userscript/**', 'js/ai/**', 'package-lock.json']) {
    assert.ok(sandbox.includes(`- '${target}'`), `missing sandbox workflow path: ${target}`);
  }
  const fast = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  // #10207: stop at any sibling step or enclosing job, regardless of name.
  const scope = fast.split(/^      - name: WO-2 quality gates/m)[1].split(/\n {0,6}\S/, 1)[0];
  const [env, commands] = scope.split('run: |');
  assert.match(env, /EVENT_NAME: \$\{\{ github\.event_name \}\}/);
  assert.match(env, /PR_BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \|\| '' \}\}/);
  assert.doesNotMatch(commands, /\$\{\{/);
  assert.match(commands, /--base "\$PR_BASE_SHA"/);
});

test('#10174: PR code cannot run with the autofix push credential', () => {
  const build = fs.readFileSync(new URL('../../.github/workflows/generated-userscript-autofix.yml', import.meta.url), 'utf8');
  const publish = fs.readFileSync(new URL('../../.github/workflows/generated-userscript-publish.yml', import.meta.url), 'utf8');
  assert.match(build, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(build, /contents: write|GH_TOKEN:/);
  assert.match(build, /actions\/upload-artifact@[a-f0-9]{40}/);
  assert.match(publish, /workflow_run:\n    workflows: \['Generated userscript autofix'\]/);
  assert.match(publish, /permissions:\n      contents: write/);
  assert.match(publish, /workflow_run\.head_repository\.id == github\.event\.repository\.id/);
  assert.match(publish, /workflow_run\.path == '\.github\/workflows\/generated-userscript-autofix\.yml'/);
  assert.match(publish, /actions\/download-artifact@[a-f0-9]{40}/);
  assert.match(publish, /run-id: \$\{\{ github\.event\.workflow_run\.id \}\}/);
  assert.match(publish, /ref: \$\{\{ github\.sha \}\}/);
  assert.doesNotMatch(publish, /\b(?:npm|npx)\s|git (?:checkout|switch|reset)|ref: .*workflow_run/);
  assert.match(publish, /\.head\.sha == env\.HEAD_SHA/);
  assert.match(publish, /test "\$mode" = enforce/);
  assert.match(publish, /git read-tree "\$HEAD_SHA"/);
  assert.match(publish, /git commit-tree .* -p "\$HEAD_SHA"/);
  assert.match(publish, /git hash-object -w --no-filters/);
  assert.match(publish, /git update-index --add --cacheinfo/);
  assert.match(publish, /git diff --cached --quiet/);
  assert.match(publish, /github\.event\.workflow_run\.head_branch != 'main'/);
});

test('#10207: legacy main diagnostics retain registry coverage without a rerun workflow', () => {
  const registry = JSON.parse(fs.readFileSync(new URL('../registry/wo2.json', import.meta.url), 'utf8'));
  const entry = registry.tests.find(item => item.path === 'tests/validation/red-main-freeze-release.test.mjs');
  assert.equal(entry?.lane, 'pr-fast');
  assert.equal(entry?.runner, 'node-test');
  assert.equal(fs.existsSync(new URL('../../.github/workflows/red-main-freeze-release.yml', import.meta.url)), false);
});

// REG-CI-REUSE: #10273 built pr-full for 121s while the same PR already built
// WASM in run 52813409083. Never let a missing projection select stale files.
test('PR registry shares only current-run WASM, retaining standalone builds', () => {
  const read = file => fs.readFileSync(new URL('../../.github/' + file, import.meta.url), 'utf8');
  const gate = read('workflows/pr-fast-gate.yml');
  const full = read('actions/registry-full/action.yml');
  const reg = read('workflows/test-registry.yml');
  assert.doesNotMatch(reg, /^  pull_request:/m);
  // #10274: a manual target can predate the action. Only one copy may run.
  assert.match(reg, /ref: \$\{\{ github.sha \}\}\n          path: \.registry-workflow\n          sparse-checkout: \.github\/actions\/registry-full/);
  assert.match(reg, /uses: \.\/\.registry-workflow\/\.github\/actions\/registry-full\n        if: inputs.sha && inputs.sha != github.sha/);
  assert.match(reg, /uses: \.\/\.github\/actions\/registry-full\n        if: "!inputs.sha \|\| inputs.sha == github.sha"/);
  assert.match(reg, /github.event_name == 'push' \|\| github.event_name == 'workflow_dispatch'/);
  assert.match(gate, /^  pr-full:\n    needs: registry-wasm[\s\S]*?rebuilt: \$\{\{ needs.registry-wasm.outputs.rebuilt \}\}/m);
  assert.match(gate, /sha256sum wasm\/hex_engine.wasm js\/core\/hex-engine-wasm.js/);
  assert.match(full, /if: inputs.rebuilt == 'true'[\s\S]*?name: registry-current-source-wasm[\s\S]*?sha256sum --check[\s\S]*?run-registry\.mjs --lane pr-full/);
  assert.doesNotMatch(full, /run-id:|continue-on-error:|github-token:/);
  assert.match(full, /if: inputs.rebuilt != 'true'[\s\S]*?node scripts\/build-wasm.mjs/);
  assert.match(full, /rebuilt:\n[\s\S]*?default: 'false'/);
  assert.match(gate, /ready_for_review.*'ready'.*'code'/);
  assert.match(gate, /^    types: \[opened, synchronize, reopened, ready_for_review\]$/m);
  assert.doesNotMatch(read('workflows/pr-metadata.yml'), /registry-wasm:|registry-pr-fast:|pr-full:/);
  for (const job of ['registry-wasm','registry-pr-fast','pr-full']) {
    const block = gate.split('\n  '+job+':\n')[1].split(/^  \S/m)[0];
    assert.match(block, /github\.event\.action != 'ready_for_review'/);
  }
  for (const name of ['toolchain-image','decompiler-quality']) {
    const workflow = read('workflows/'+name+'.yml');
    assert.match(workflow, /types: \[opened, synchronize, reopened\]/);
    assert.doesNotMatch(workflow, /pull_request\.draft/);
  }
  assert.match(read('workflows/codeql-javascript.yml'), /CODEQL_ACTION_OVERLAY_ANALYSIS: 'false'/);
  assert.match(gate, /if: steps\.browsers\.outputs\.needed == 'true'[\s\S]*?actions\/cache\/restore@[\da-f]{40}[\s\S]*?playwright install --with-deps chromium webkit/);
});

test('REG-CI-REUSE rejects missing or changed WASM before installing either file', () => {
  const action = fs.readFileSync(new URL('../../.github/actions/registry-full/action.yml', import.meta.url), 'utf8');
  const script = action.split('    - name: Verify and install WASM and wrapper only')[1]
    .split('      run: |\n')[1].split('\n    - name:')[0];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-projection-'));
  const source = path.join(tmp, 'registry-projection');
  const workspace = path.join(tmp, 'checkout');
  try {
    const files = ['wasm/hex_engine.wasm', 'js/core/hex-engine-wasm.js'];
    for (const file of files) {
      for (const dir of [source, workspace]) fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(source, file), file);
    }
    const hashes = Buffer.from(files.map(file => hash(file) + '  ' + file + '\n').join('')).toString('base64');
    const run = (value = hashes) => spawnSync('bash', ['-c', script], {
      env: { ...process.env, RUNNER_TEMP: tmp, GITHUB_WORKSPACE: workspace, PROJECTION_HASHES: value },
    }).status;
    assert.notEqual(run(''), 0);
    fs.writeFileSync(path.join(source, files[1]), 'stale');
    assert.notEqual(run(), 0);
    fs.unlinkSync(path.join(source, files[1]));
    assert.notEqual(run(), 0);
    assert.equal(fs.existsSync(path.join(workspace, files[0])), false);
    fs.writeFileSync(path.join(source, files[1]), files[1]);
    assert.equal(run(), 0);
    for (const file of files) assert.equal(fs.readFileSync(path.join(workspace, file), 'utf8'), file);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// #10273: main run 52825188963 loaded a pre-auto_fusion engine and compared
// a new loader to yesterday's train. Only use the exact push's sync output.
test('main check inputs require successful same-repository main push and intact artifacts', async () => {
  const { selectProducer, installProjection, cancelledSync } = await import('../../tools/ci/main-projection.mjs');
  const { projectionMetadata } = await import('../../tools/validation/generated-train.mjs');
  const repo = 'example/project';
  const run = { id: 123, run_attempt: 1, event:'push', head_branch:'main', head_sha:SHA,
    path:'.github/workflows/generated-userscript-main-sync.yml', head_repository:{full_name:repo},
    repository:{full_name:repo}, status:'completed', conclusion:'success' };
  assert.equal(selectProducer([run], repo, SHA)?.id, 123);
  const cancelled = {...run, conclusion:'cancelled'};
  assert.equal(cancelledSync([cancelled],repo,SHA),true);
  assert.equal(cancelledSync([cancelled],repo,'d'.repeat(40)),false);
  assert.equal(cancelledSync([{...cancelled, event:'pull_request'}],repo,SHA),false);
  assert.equal(cancelledSync([{...cancelled, conclusion:'failure'}],repo,SHA),false);
  for (const override of [{head_sha:'b'.repeat(40)}, {head_branch:'other'}, {event:'pull_request'},
    {event:'workflow_dispatch'}, {path:'wrong.yml'}, {head_repository:{full_name:'fork/project'}},
    {repository:{full_name:'other/project'}}, {conclusion:'failure'}, {status:'in_progress'}]) {
    assert.equal(selectProducer([{...run,...override}], repo, SHA), undefined);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'main-projection-'));
  const source = path.join(tmp, 'inputs'), dest = path.join(tmp, 'dest');
  try {
    const trainProjection = projectionMetadata();
    const read = file => fs.readFileSync(new URL('../../.github/' + file, import.meta.url), 'utf8');
    const sync = read('workflows/generated-userscript-main-sync.yml');
    const upload = sync.split('      - name: Upload main check inputs')[1].split('      - name:')[0];
    assert.match(upload, /if: github.event_name == 'push' && steps.plan.outputs.build == 'true'/);
    assert.ok(upload.includes('name: main-inputs-${{ github.sha }}'));
    for (const file of ['MANIFEST.json', ...Object.keys(trainProjection.artifactBlobs)]) {
      assert.ok(upload.includes('            '+file+'\n'), file);
    }
    assert.match(read('workflows/invariant-gates.yml'), /if: github.event_name == 'push' && matrix.prepareGenerated == 'true'[\s\S]+?run: node tools\/ci\/main-projection.mjs/);
    assert.match(read('actions/registry-full/action.yml'), /node tools\/ci\/main-projection.mjs --wasm-only[\s\S]+?steps.main-wasm.outputs.ready != 'true'/);
    const files = Object.keys(trainProjection.artifactBlobs);
    for (const file of files) {
      for (const dir of [source, dest]) fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true});
      fs.copyFileSync(file, path.join(source,file));
    }
    const manifest = (baseCommit = SHA.slice(0,12)) => fs.writeFileSync(path.join(source,'MANIFEST.json'),
      JSON.stringify({baseCommit,trainProjection}));
    manifest('bad');
    assert.throws(() => installProjection(source, dest, SHA), /identity/);
    manifest();
    fs.writeFileSync(path.join(source,files.at(-1)), 'corrupt');
    assert.throws(() => installProjection(source, dest, SHA), /blob/);
    assert.ok(!fs.existsSync(path.join(dest,files[0])));
    fs.copyFileSync(files.at(-1), path.join(source, files.at(-1)));
    installProjection(source, dest, SHA, true);
    assert.ok(fs.existsSync(path.join(dest,'wasm/hex_engine.wasm')));
    assert.ok(!fs.existsSync(path.join(dest,'userscript/hex.user.template.js')));
    installProjection(source, dest, SHA);
    for (const file of files) assert.deepEqual(fs.readFileSync(path.join(dest,file)),fs.readFileSync(file));
  } finally {
    fs.rmSync(tmp,{recursive:true, force:true});
  }
});

test('#10273: both native jobs bound package downloads as well as index requests', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/cpp-native-tests.yml', import.meta.url), 'utf8');
  const setup = workflow.split('run: &native_setup |')[1]?.split('\n\n')[0] ?? '';
  assert.match(workflow, /run: \*native_setup/);
  assert.match(setup, /transport=\(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30\)/);
  for (const phase of ['update','install']) assert.ok(setup.includes('sudo apt-get "${transport[@]}" '+phase));
  assert.equal(spawnSync('bash',['-n'],{ input:setup }).status,0);
});

// #10275 ran 52845229757 after 52841268772 had already completed on the
// same head. A first transition from draft still needs the entire proof.
test('ready events reuse only a complete exact PR accuracy proof', async () => {
  const { readyProof } = await import('../../tools/ci/ready-accuracy.mjs');
  const repo = { id:7 };
  const meta = {repoId:repo.id, headSha:SHA, branch:'feature', opened:'2026-12-30T20:00:00Z'};
  const run = {id:19,workflow_id:17,head_sha:SHA,head_branch:'feature',run_attempt:1,
    repository:repo,head_repository:repo,path:'.github/workflows/cross-binary-accuracy.yml',
    created_at:'2026-12-30T21:00:00Z',status:'completed',conclusion:'success',event:'workflow_dispatch'};
  const steps = ['Require complete plan, prepare and measurement of every cache miss',
    'Verify source projection proof','Validate all 24 raw partition results','Recombine canonical pseudoc samples and merge targets',
    'Accuracy regression gate','Current-main baseline regression gate','Upload combined results'].map(name=>({name,conclusion:'success'}));
  const jobs = ['accuracy','wo3-lobo','Notify final-head admission'].map((name,i) =>
    ({id:i+1,name,status:'completed',conclusion:'success',steps:i===0?steps:[]}));
  const artifact = {id:81,expired:false,size_in_bytes:500,name:'accuracy-results',workflow_run:{head_sha:SHA}};
  const api = ({runs=[run], checks=jobs, file=artifact, latest=run}={}) => async route => {
    if (route === 'actions/workflows/cross-binary-accuracy.yml') return {id:17,path:run.path};
    if (route === 'actions/workflows/17/runs?event=workflow_dispatch&head_sha='+SHA+'&per_page=100') return {total_count:runs.length,workflow_runs:runs};
    if (route === 'actions/runs/19/attempts/1/jobs?per_page=100') return {total_count:checks.length,jobs:checks};
    if (route === 'actions/runs/19/artifacts?per_page=100') return {total_count:1,artifacts:[file]};
    if (route === 'actions/runs/19') return latest;
    throw Error('unexpected '+route);
  };
  assert.equal(await readyProof(api(),meta),19);
  for (const invalid of [{runs:[]},{runs:[{...run,head_sha:'f'.repeat(40)}]},
    {runs:[{...run,head_repository:{id:9}}]},{runs:[{...run,head_branch:'other'}]},
    {runs:[{...run,status:'in_progress'}]}, {checks:jobs.slice(0,2)}, {checks:jobs.slice(1)},
    {file:{...artifact,expired:true}}, {latest:{...run,run_attempt:2}}, {latest:{...run,created_at:'2026-12-29T00:00:00Z'}}]) {
    assert.equal(await readyProof(api(invalid),meta),null);
  }
  const gate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml',import.meta.url),'utf8');
  assert.match(gate,/PR_ACTION.*ready_for_review.*GITHUB_BASE_REF.*main/);
  assert.ok(gate.includes('git merge-base --is-ancestor "$BASE_SHA" "$HEAD_SHA"'));
  assert.ok(gate.includes('git archive "$BASE_SHA" scripts/accuracy-reuse.mjs tools/ci/ready-accuracy.mjs'));
});

test('#10275: both UI engines consume only exact main push inputs while a train is pending', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/ui-regression.yml', import.meta.url), 'utf8');
  const chromium = workflow.split('\n  chromium:\n')[1].split('\n  webkit:\n')[0];
  const webkit = workflow.split('\n  webkit:\n')[1].split('\n  browser-matrix:\n')[0];
  assert.match(chromium, /if: github.event_name == 'push'[\s\S]*?node tools\/ci\/main-projection.mjs --locate/);
  assert.match(chromium, /actions\/download-artifact@[0-9a-f]{40}[\s\S]*?name: main-inputs-\$\{\{ github.sha \}\}[\s\S]*?run-id: \$\{\{ steps.producer.outputs.run \}\}/);
  assert.match(chromium, /node tools\/ci\/main-projection.mjs --install-ui/);
  assert.ok(chromium.includes("if: steps.producer.outputs.rebuild == 'true'"));
  assert.ok(chromium.includes('HEX_CI_WASM_INVENTORY='));
  assert.ok(chromium.includes('node scripts/build-wasm.mjs'));
  for (const anchor of ['find_inputs','download_inputs','verify_inputs','rebuild_inputs']) {
    assert.ok(chromium.includes('- &'+anchor));
    assert.ok(webkit.includes('- *'+anchor));
  }
});

// REG-PR-TRAIN-WASM: #10278 spent 109 s rebuilding a byte-identical
// engine. Only a merged main manifest may certify the checkout.
test('pr-full uses the merged engine only for unchanged inputs and both verified outputs', async () => {
  const action = fs.readFileSync(new URL('../../.github/actions/registry-full/action.yml', import.meta.url), 'utf8');
  assert.match(action, /github\.event_name == 'pull_request' && github\.base_ref == 'main'/);
  assert.match(action, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(action, /steps\.committed-wasm\.outputs\.ready != 'true'[\s\S]+?node scripts\/build-wasm.mjs/);
  const { verifiedEngine } = await import('../../tools/ci/committed-engine.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-engine-'));
  const git = (...args) => {
    const p = spawnSync('git', args, {cwd:root, encoding:'utf8'});
    assert.equal(p.status, 0, p.stderr);
    return p.stdout.trim();
  };
  const write = (p, value) => {
    fs.mkdirSync(path.dirname(path.join(root, p)), {recursive:true});
    fs.writeFileSync(path.join(root, p), value);
  };
  const commit = () => {
    git('add','.');
    git('-c','user.name=Fixture','-c','user.email=test@example.org','commit','-qm','fixture');
    return git('rev-parse','HEAD');
  };
  try {
    git('init','-q');
    write('cpp/engine.cpp','initial');
    const source = commit();
    const { sourceFingerprint } = await import('../../tools/validation/generated-train.mjs');
    const fingerprint = sourceFingerprint(root);
    const files = ['wasm/hex_engine.wasm','js/core/hex-engine-wasm.js'];
    const blobs = {};
    for (const p of files) {
      write(p, p);
      blobs[p] = git('hash-object', p);
    }
    const manifest = {entries:'x'.repeat(1100000), baseCommit:source.slice(0,12), trainProjection:{version:1, sourceFingerprint:fingerprint, artifactBlobs:blobs}};
    write('MANIFEST.json', JSON.stringify(manifest));
    const base = commit();
    write('docs/guide.md','unrelated');
    commit();
    assert.equal(verifiedEngine(root,base), true);
    assert.equal(verifiedEngine(root,source), false);
    assert.equal(verifiedEngine(root,''), false);
    for (const p of [...files,'cpp/engine.cpp','wasm/other.c','third_party/header.h','scripts/build-wasm.mjs','tools/ci/compiler-cache.mjs']) {
      write(p,'different');
      commit();
      assert.equal(verifiedEngine(root,base), false, p);
      git('reset','--hard',base);
    }
    // #10281: a new, untracked header can affect a local compiler invocation.
    write('cpp/local.h', 'untracked');
    assert.equal(verifiedEngine(root,base), false, 'untracked compiler input');
    fs.unlinkSync(path.join(root, 'cpp/local.h'));
    write('cpp/engine.cpp', 'main ahead of its published engine');
    const stale = commit();
    assert.equal(verifiedEngine(root,stale), false, 'inherited change on main');
    manifest.baseCommit = stale.slice(0,12);
    write('MANIFEST.json',JSON.stringify(manifest));
    assert.equal(verifiedEngine(root,commit()), false, 'incorrect train fingerprint');
    git('reset','--hard',base);
    manifest.baseCommit = source.slice(0,12);
    write(files[0], 'dirty');
    assert.equal(verifiedEngine(root,base), false);
    blobs[files[0]] = git('hash-object',files[0]);
    write('MANIFEST.json', JSON.stringify(manifest));
    commit();
    assert.equal(verifiedEngine(root,base), false, 'a PR cannot certify its own output');
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

// REG-CI-BROWSER-PROBE: #10278 spent another 22 s on package setup
// after a browser cache hit. A hit alone does not prove the OS libraries.
test('the x86 shard only avoids provisioning after both browsers actually start', () => {
  const gate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml',import.meta.url),'utf8');
  const step = gate.split('      - name: Provision browsers only on the x86 closure shard')[1].split('\n      - name:')[0];
  assert.match(step,/steps\.browsers\.outputs\.needed == 'true'/);
  assert.match(step,/\[chromium, webkit\][\s\S]*?await browserType\.launch\([\s\S]*?await browser\.close\(/);
  assert.match(step,/if ! probe_browsers; then[\s\S]*?! probe_browsers; then\s+npx --no-install playwright install --with-deps chromium webkit\s+fi/);
});

// REG-CI-NODE-CACHE: #10278 launches thousands of independent Node processes.
// Reuse compiled modules in one runner only, never test outcomes across jobs.
test('registry processes use a job-local Node compile cache', () => {
  for (const [file, lane] of [
    ['workflows/pr-fast-gate.yml', 'pr-fast'],
    ['actions/registry-full/action.yml', 'pr-full'],
  ]) {
    const yaml = fs.readFileSync(new URL('../../.github/' + file, import.meta.url), 'utf8');
    const step = yaml.split('- name: Run registry lane ' + lane)[1].split('- name: Upload registry summary')[0];
    assert.match(step, /NODE_COMPILE_CACHE: \$\{\{ runner\.temp \}\}\/registry-bytecode/);
    assert.match(step, /run: node tools\/validation\/run-registry\.mjs --lane/);
    assert.equal(yaml.match(/registry-bytecode/g)?.length, 1);
  }
});

// REG-PR-BINARYEN: #10281 spent 34s installing just binaryen even after
// the merged engine had made a local build unnecessary.
test('pr-full requires wasm-opt for the local build and always checks LLVM', () => {
  const action = fs.readFileSync(new URL('../../.github/actions/registry-full/action.yml', import.meta.url),'utf8');
  const build = action.split('- name: Build current WASM for pr-full')[1].match(/if: (.+)/)[1];
  assert.ok(action.includes('NEEDS_BUILD: ${{ ' + build + ' }}'));
  assert.match(action, /id: committed-wasm[\s\S]+?Install the frozen native proof toolchain/);
  assert.ok(action.includes('if frozen_present && { [[ "$NEEDS_BUILD" == false ]] || command -v wasm-opt >/dev/null; }; then'));
  assert.match(action, /install .*binaryen[\s\S]+?for tool in "\$\{frozen_tools\[@\]\}"/);
});

// REG-CI-CORE-BYTECODE (#10281): 95 core files import overlapping modules.
// Keep this local to the source step, outside credentialed WO-2 commands.
test('the core suite reuses only private Node bytecode across processes', () => {
  const gate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml',import.meta.url),'utf8');
  const step = gate.split('- name: Core identity and evidence contracts')[1].split('- name:')[0];
  assert.match(step, /NODE_COMPILE_CACHE: \$\{\{ runner\.temp \}\}\/core-bytecode\s+run: npm run core:test/);
  assert.equal(gate.split('core-bytecode').length, 2);
});

// REG-CI-WEBKIT-DEPS (#10281): cached WebKit needed libevent on Ubuntu 24.
// Try the headless libraries only after a failed launch on a cache hit.
// Any missing browser or failed repair must reach the full installer.
test('cached browser repair requires a second live probe and preserves the installer on any miss', () => {
  const gate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const block = gate.split('      - name: Provision browsers only on the x86 closure shard')[1].split('\n      - name:')[0];
  assert.match(block, /BROWSER_CACHE_HIT: \$\{\{ steps\.browser-cache\.outputs\.cache-hit \}\}/);
  // #10281, run 52882342578: after libevent, WPE still could not load
  // libwayland-server.so.0 and the full installer fetched another 203 MB.
  assert.match(block, /\blibwayland-server0\b/);
  assert.ok(block.includes('UBUNTU_SOURCE: ${{ steps.native-tools.outputs.source }}'));
  const script = block.split('        run: |\n')[1].replace(/^          /gm, '');
  const cases = [
    ['true', 1, 0, 'probe'],
    ['true', 2, 0, 'probe apt probe'],
    ['true', 3, 0, 'probe apt probe full'],
    ['true', 2, 1, 'probe apt full'],
    ['true', 2, 0, 'probe full', ''],
    ['false', 2, 0, 'probe full'],
    ['', 2, 0, 'probe full'],
  ];
  for (const [hit, ready, apt, expected, source = '/tmp/official.list'] of cases) {
    const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', [
      'attempt=0',
      'node() { cat >/dev/null; echo probe; (( ++attempt >= ' + ready + ' )); }',
      'sudo() { echo apt; [[ "$*" == *libevent-2.1-7t64* && "$*" == *libwayland-server0* && "$*" == *Dir::Etc::sourcelist=/tmp/official.list* ]] || exit 7; return ' + apt + '; }',
      'npx() { [[ "$*" == "--no-install playwright install --with-deps chromium webkit" ]] || exit 8; echo full; }',
      script,
    ].join('\n')], { env: { ...process.env, BROWSER_CACHE_HIT: hit, UBUNTU_SOURCE: source }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split(/\s+/).join(' '), expected);
  }
});

// REG-CI-APT-STAGING (#10281): transport timeouts per request did not
// bound the whole native tool download. Never replay a dpkg transaction.
test('native registry packages use a bounded download and a single offline install', () => {
  const gate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml',import.meta.url),'utf8');
  const setup = gate.split('      - name: Install the frozen native proof toolchain')[1]
    .split('          if frozen_present; then')[1].split('          for tool in "${frozen_tools[@]}"')[0];
  const script = 'if frozen_present; then' + setup;
  const cases = [
    ['ready', 0, ''],
    ['normal', 0, 'refresh mirror install'],
    ['slow-index', 0, 'refresh refresh archive install'],
    ['stale', 0, 'refresh mirror refresh archive install'],
    ['update-fail', 100, 'refresh mirror refresh'],
    ['download-fail', 124, 'refresh mirror refresh archive'],
    ['install-fail', 100, 'refresh mirror install'],
  ];
  const stubs = [
    'set -eo pipefail',
    'frozen_present() { [[ "$MODE" == ready ]]; }',
    'sudo() {',
    '  [[ "$*" == *Dir::Etc::sourceparts=-* ]] || exit 21',
    '  if [[ "$*" == *" update "* ]]; then',
    '    echo refresh',
    '    [[ "$1" == timeout && "$*" == *Error-Mode=any* ]] || exit 22',
    '    if [[ "$*" == *ubuntu.sources* ]]; then [[ "$MODE" != slow-index ]] || return 124; elif [[ "$MODE" == update-fail ]]; then return 100; fi',
    '  else',
    '    [[ "$*" == *"clang-18 lld-18 llvm-18 lldb-18 qemu-user gcc-aarch64-linux-gnu libc6-dev-arm64-cross"* ]] || exit 23',
    '    if [[ "$*" == *--download-only* ]]; then',
    '      [[ "$1" == timeout && "$*" == *--kill-after=* ]] || exit 24',
    '      if [[ "$*" == *ubuntu.sources* ]]; then',
    '        echo mirror',
    '        if [[ "$MODE" != normal && "$MODE" != install-fail ]]; then return 124; fi',
    '      else',
    '        echo archive',
    '        if [[ "$MODE" == download-fail ]]; then return 124; fi',
    '      fi',
    '    else',
    '      [[ "$1" == apt-get && "$*" == *--no-download* ]] || exit 25',
    '      echo install',
    '      if [[ "$MODE" == install-fail ]]; then return 100; fi',
    '    fi',
    '  fi',
    '}',
  ].join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apt-stage-'));
  try {
    for (const [mode, status, events] of cases) {
      const output = path.join(dir, mode);
      const r = spawnSync('bash',['-c', stubs + '\n' + script], {
        env: { ...process.env, TMPDIR: dir, MODE: mode, GITHUB_OUTPUT: output }, encoding:'utf8',
      });
      assert.equal(r.status,status,mode + ': ' + r.stderr);
      const calls = r.stdout.trim().split('\n').filter(line => /^(mirror|refresh|install|archive)$/.test(line));
      assert.equal(calls.join(' '),events,mode);
      if (!status && mode !== 'ready') {
        const line = fs.readFileSync(output, 'utf8').trim();
        assert.match(line,mode === 'normal' ? /^source=\/etc\/apt\/sources\.list\.d\/ubuntu\.sources$/ : /^source=.*\.list$/);
      } else assert.equal(fs.existsSync(output),false);
    }
    assert.match(script,/signed-by=\/usr\/share\/keyrings\/ubuntu-archive-keyring.gpg/);
    assert.doesNotMatch(script,/allow-unauthenticated|trusted=yes/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

// #10281: checkout and tool installation used 113 runner-seconds in
// 52883847284. Never run project scripts until the independent setup exits.
test('native setup overlaps checkout and publishes its environment only on success', () => {
  const gate = fs.readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml',import.meta.url),'utf8');
  const job = gate.split('\n  registry-pr-fast:\n')[1].split('\n  cross-binary-dispatch:')[0];
  assert.match(job, /id: native-start[\s\S]*?actions\/checkout@[\s\S]*?Assert exact target SHA[\s\S]*?id: native-tools[\s\S]*?npm ci/);
  const script = id => job.split('id: ' + id + '\n')[1].split('        run: |\n')[1]
    .split('\n      - ')[0].replace(/^          /gm, '');
  const launch = script('native-start');
  const join = script('native-tools');
  // REG-NATIVE-START: status 100 was masked by cat: started: No such file.
  assert.match(launch, /date \+%s > "\$dir\/started"\n[ ]*echo "dir=\$dir"[^\n]*\n[ ]*\(/);
  assert.ok(join.includes('status'));
  assert.match(job, /NATIVE_DIR: \$\{\{ steps\.native-start\.outputs\.dir \}\}/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native join-'));
  try {
    fs.writeFileSync(path.join(dir,'started'),'0');
    fs.writeFileSync(path.join(dir,'log'),'pending');
    const expired = spawnSync('bash',['-ec',join], {
      env: { ...process.env, NATIVE_DIR: dir }, encoding:'utf8', timeout:5000,
    });
    assert.equal(expired.status,1);
    assert.match(expired.stdout,/did not finish/);
    for (const code of [0, 100]) {
      const env = { ...process.env, RUNNER_TEMP: dir, GITHUB_OUTPUT: path.join(dir,'start'+code),
        GITHUB_ENV: path.join(dir,'env'+code) };
      const body = launch.slice(0,launch.indexOf('frozen_tools=(')) + [
        'echo CLANG=example >> "$GITHUB_ENV"',
        'echo source=example >> "$GITHUB_OUTPUT"',
        'echo example-log',
        '(exit ' + code + ')',
        'echo completed',
      ].join('\n') + '\n' + launch.slice(launch.lastIndexOf(') </dev/null'));
      const start = spawnSync('bash', ['-ec',body], {env,encoding:'utf8',timeout:5000});
      assert.equal(start.status,0,start.stderr);
      env.NATIVE_DIR = fs.readFileSync(env.GITHUB_OUTPUT,'utf8').match(/^dir=(.+)$/m)[1];
      env.GITHUB_OUTPUT = path.join(dir,'joined'+code);
      const end = spawnSync('bash',['-ec',join], {env,encoding:'utf8',timeout:5000});
      assert.equal(end.status,code,end.stderr);
      assert.match(end.stdout,/example-log/);
      if (!code) {
        assert.equal(fs.readFileSync(env.GITHUB_ENV,'utf8'),'CLANG=example\n');
        assert.equal(fs.readFileSync(env.GITHUB_OUTPUT,'utf8'),'source=example\n');
      } else {
        assert.equal(fs.existsSync(env.GITHUB_OUTPUT),false);
        assert.equal(fs.existsSync(env.GITHUB_ENV),false);
      }
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

// REG-DISPATCH-USER-SYNC: run 53013807364 compared a source branch's
// runtime with main's older loader. Execute the actual preparation step.
test('invariant dispatch prepares userscript inputs only for a source branch at its own head', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/invariant-gates.yml', import.meta.url), 'utf8');
  const step = workflow.split('- name: Prepare source branch userscript for manual verification')[1]?.split('\n      - name:')[0];
  assert.ok(step, 'missing manual source preparation');
  assert.match(step, /if: github.event_name == 'workflow_dispatch' && inputs.sha == github.sha && matrix.name == 'analysis-proof'/);
  const script = step.split('run: |\n')[1].replace(/^          /gm, '');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-dispatch-'));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding:'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const run = (ref = 'refs/heads/perf/search') => spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
    cwd, encoding:'utf8', env:{ ...process.env, GITHUB_REF:ref },
  });
  try {
    git('init', '-q');
    git('config', 'user.email', 'ci@example.com');
    git('config', 'user.name', 'CI');
    const policy = 'tools/validation/generated-output-policy.mjs';
    fs.mkdirSync(path.join(cwd, 'tools/validation'), { recursive:true });
    fs.copyFileSync(new URL('../../'+policy, import.meta.url), path.join(cwd, policy));
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts:{ 'userscript:build':'echo built > marker' } }));
    const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); };
    commit();
    assert.notEqual(run().status, 0, 'missing comparison base must fail');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const marker = path.join(cwd, 'marker');
    const unchanged = ref => {
      const result = run(ref);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.existsSync(marker), false);
    };
    unchanged();
    fs.writeFileSync(path.join(cwd, 'source.js'), 'changed');
    commit();
    for (const ref of ['refs/heads/main', 'refs/heads/release', 'refs/heads/dev-agent-hardening/integration/a', 'refs/heads/automation/generated-test', 'refs/tags/v1']) unchanged(ref);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'built');
    fs.unlinkSync(marker);
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts:{ 'userscript:build':'exit 1' } }));
    assert.notEqual(run().status, 0, 'build errors must fail the job');
    git('restore', 'package.json');
    fs.writeFileSync(path.join(cwd, 'MANIFEST.json'), '{}');
    commit();
    unchanged();
  } finally {
    fs.rmSync(cwd, { recursive:true, force:true });
  }
});
