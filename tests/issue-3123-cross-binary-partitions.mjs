import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  partitionFiles,
  partitionDigest,
  staticDependencyClosure,
  featureEntryModules,
} from '../scripts/accuracy-partition-cache-key.mjs';
import {
  ALL_PARTITIONS,
  HEAVY_PARTITIONS,
  LIGHT_PARTITIONS,
  TARGETS,
  missMatrix,
  resultKeys,
} from '../scripts/accuracy-plan.mjs';
import { accuracyTriggerPatterns, matchesTrigger } from '../scripts/accuracy-trigger-paths.mjs';
await import('./accuracy-reuse.test.mjs');

const workflow=fs.readFileSync('.github/workflows/cross-binary-accuracy.yml','utf8');
const fastGate=fs.readFileSync('.github/workflows/pr-fast-gate.yml','utf8');
const partitions=JSON.parse(fs.readFileSync('tests/accuracy-partitions.json','utf8'));
const section=(source,name,next)=>{const start=source.indexOf(`\n  ${name}:\n`);assert.notEqual(start,-1,`missing ${name} job`);const end=next?source.indexOf(`\n  ${next}:\n`,start+1):source.length;return source.slice(start,end<0?source.length:end);};
const plan=section(workflow,'plan','prepare'), prepare=section(workflow,'prepare','measure'), measure=section(workflow,'measure','accuracy'), aggregate=section(workflow,'accuracy');
const targets=['BattleCats','YWP','TsumTsum'];
const rawPartitions=['core','pinpoint','pinpoint-full','pinpoint-partial-full','pseudoc-0','pseudoc-1','pseudoc-2','pseudoc-3'];

// --- Partition contract (unchanged) -----------------------------------------
assert.deepEqual(partitions.core,['sections','funcs','funcs-guess','disasm','kinds','calls','refs','imports','objc','selstub','strings','xrefs','funcname','selffield','role','apimeaning','summary','expr','formula']);
assert.deepEqual(partitions.pinpoint,['pinpoint','pinpoint-partial','pinpoint-exact-identity','pinpoint-typeclass','pinpoint-verdict','pinpoint-cxx','pinpoint-swift']);
assert.deepEqual(partitions['pinpoint-full'],['pinpoint-full']);
assert.deepEqual(partitions['pinpoint-partial-full'],['pinpoint-partial-full']);
for(let i=0;i<4;i++) assert.deepEqual(partitions[`pseudoc-${i}`],['pseudoc']);
assert.deepEqual([...ALL_PARTITIONS].sort(),[...rawPartitions].sort(),'planner must cover every partition exactly once');
assert.deepEqual(TARGETS.map((t)=>t.name),targets);
for(const target of TARGETS){
  assert.ok(prepare.includes(`name: ${target.name}`)&&prepare.includes(`file: ${target.file}`)&&prepare.includes(`oracle: ${target.oracle}`),`prepare matrix and planner disagree on ${target.name}`);
}

// --- Plan: one runner restores all 24 exact keys, no prefix restores ---------
for(const target of targets) for(const partition of rawPartitions){
  assert.ok(plan.includes(`path: accuracy-part-${target}-${partition}.json\n          key: \${{ fromJSON(steps.keys.outputs.keys)['${target}-${partition}'] }}`),`plan must restore ${target}-${partition} by its exact key`);
}
// Compiler-object cache fallbacks are not measurement-result or oracle fallbacks.
const compilerCacheSteps = new Map([
  ['Restore read-only WASM compiler cache', /actions\/cache\/restore@(?:v4|[a-f0-9]{40})/],
  ['Restore & warm WASM compiler cache (main)', /actions\/cache@(?:v4|[a-f0-9]{40})/],
]);
const compilerCachePath = 'path: ${{ runner.temp }}/hex-toolchain-work/wasm-ccache';
const compilerCachePrefix = 'hex-ccache-wasm-ubuntu24-llvm18-${{ env.HEX_CI_TOOLCHAIN_DIGEST }}-';
const planSteps = new Set(plan.split(/(?=^      - )/m));
const nonCompilerSteps = workflow.split(/(?=^      - )/m).filter((step) => {
  const name = /^      - name: ([^\n]+)\n/.exec(step)?.[1];
  if (!compilerCacheSteps.has(name) || !planSteps.has(step)) return true;
  const action = /^        uses: (\S+)(?:[ \t]+#[^\n]*)?$/m.exec(step)?.[1];
  const options = [...step.matchAll(/^          ([a-z-]+): (.*)$/gm)].map((match) => match[1]);
  if (!action || !new RegExp(`^${compilerCacheSteps.get(name).source}$`).test(action)
      || !step.includes(`\n          ${compilerCachePath}\n`)
      || !step.includes(`\n          key: ${compilerCachePrefix}`)
      || !step.endsWith(`\n          restore-keys: |\n            ${compilerCachePrefix}\n`)
      || options.join(',') !== 'path,key,restore-keys') return true;
  return false;
});
assert.doesNotMatch(nonCompilerSteps.join(''),/restore-keys\s*:/,
  'result and oracle caches are exact-key only; only the two digest-scoped WASM compiler caches may fall back');
assert.match(plan,/Validate restored results[\s\S]*accuracy-result-validate\.mjs[\s\S]*rm -f "\$file"/,'invalid restored results are discarded and re-measured, never trusted');
assert.match(plan,/node scripts\/accuracy-plan\.mjs matrix --dir \./);
assert.match(plan,/Build and fingerprint exact source WASM[\s\S]*node scripts\/build-wasm\.mjs[\s\S]*sha256sum wasm\/hex_engine\.wasm js\/core\/hex-engine-wasm\.js[\s\S]*Compute exact partition result keys/,'cache identity must bind the rebuilt engine before restoring results');
assert.match(measure,/Download exact source WASM projection[\s\S]*Verify exact source WASM projection[\s\S]*sha256sum -c accuracy-wasm\.sha256[\s\S]*Measure missing partitions/,'measure the exact bytes hashed by plan');
assert.match(aggregate,/Verify source projection proof[\s\S]*Validate all 24 raw partition results/);
assert.ok(matchesTrigger('cpp/src/decompiler/ir/ir_c_backend.cpp',accuracyTriggerPatterns()),'native source changes require accuracy');
assert.ok(matchesTrigger('third_party/example.cpp',accuracyTriggerPatterns()),'vendor source changes require accuracy');
for (const helper of ['tools/ci/compiler-cache.mjs', 'tools/ci/wasm-inventory.mjs']) {
  assert.ok(matchesTrigger(helper, accuracyTriggerPatterns()), `${helper} changes require accuracy`);
}
assert.ok(!matchesTrigger('tools/ci/local-quality-cache.mjs', accuracyTriggerPatterns()),
  'unrelated CI helpers must not trigger accuracy');
const keys=resultKeys({oraclePythonVersion: '3.12.13', oracleInputHash: 'a'.repeat(64)});
assert.equal(Object.keys(keys).length,24);
assert.equal(new Set(Object.values(keys)).size,24);
for(const key of Object.values(keys)) assert.match(key,/^accuracy-result-v9-/);
const oracleKeys = (version, hash) => resultKeys({digest: () => 'same', oraclePythonVersion: version, oracleInputHash: hash.repeat(64)});
assert.deepEqual(oracleKeys('3.12.13','a'), oracleKeys('3.12.13','a'));
for (const id of Object.keys(keys)) {
  assert.notEqual(oracleKeys('3.12.13','a')[id], oracleKeys('3.12.14','a')[id]);
  assert.notEqual(oracleKeys('3.12.13','a')[id], oracleKeys('3.12.13','b')[id]);
}

// --- Prepare: unchanged (PR #9953 wo3-lobo depends on it and its artifacts) --
assert.match(prepare,/max-parallel:\s*3/);
assert.match(prepare,/Publish prepared target inputs/);
assert.match(prepare,/name: cross-binary-input-\$\{\{ matrix\.target\.name \}\}/);

// --- Measure: misses only, heavy first (LPT), shared light runner -----------
assert.match(measure,/needs:\s*\[plan, prepare\]/);
assert.match(measure,/^\s*if: \$\{\{ !cancelled\(\) && needs\.plan\.result == 'success' && needs\.prepare\.result == 'success' && needs\.plan\.outputs\.misses != '0' \}\}/m,
  'cache misses must run after successful planning and preparation even when an earlier reuse job was skipped');
assert.match(measure,/matrix: \$\{\{ fromJSON\(needs\.plan\.outputs\.matrix\) \}\}/);
assert.match(measure,/max-parallel:\s*6/);
assert.match(measure,/timeout-minutes: \$\{\{ matrix\.kind == 'heavy' && 45 \|\| 60 \}\}/,'per-partition budget is not reduced');
assert.match(measure,/--max-old-space-size=4096 tests\/accuracy\.mjs/);
assert.match(measure,/accuracy-pseudoc-parallel\.mjs/);
assert.match(measure,/--workers=2 --shard-index="\$\{partition#pseudoc-\}" --shard-count=4/);
assert.match(measure,/test "\$\(node -p process\.version\)" = "\$PLANNED_NODE"/,'results must be produced by the Node runtime their key names');
for(const partition of rawPartitions) assert.match(measure,new RegExp(`ok_${partition.replace(/-/g,'_')} == 'true'`),`missing cache save for ${partition}`);
{
  const none=missMatrix(new Set());
  assert.equal(none.include.length,HEAVY_PARTITIONS.length*targets.length+targets.length);
  assert.deepEqual(none.include.slice(0,9).map((e)=>e.kind),Array(9).fill('heavy'),'LPT: heavy partitions are scheduled first');
  assert.deepEqual(none.include.slice(9).map((e)=>e.partitions),targets.map(()=>LIGHT_PARTITIONS.join(' ')));
  const all=new Set(targets.flatMap((t)=>rawPartitions.map((p)=>`${t}-${p}`)));
  assert.deepEqual(missMatrix(all).include,[]);
  const some=new Set(all); some.delete('YWP-pseudoc-2'); some.delete('TsumTsum-pinpoint');
  assert.deepEqual(missMatrix(some).include.map((e)=>`${e.target.name}:${e.partitions}`),['TsumTsum:pinpoint','YWP:pseudoc-2']);
}

// --- Aggregate: fail closed, all 24 validated whatever came from cache -------
assert.match(aggregate,/needs:\s*\[plan, prepare, measure, reuse\]/);
assert.match(plan,/needs: reuse[\s\S]*needs\.reuse\.outputs\.run-id == ''/);
assert.match(prepare,/needs: reuse[\s\S]*needs\.reuse\.outputs\.run-id == ''/);
assert.match(aggregate,/Download already-validated combined results[\s\S]*run-id: \$\{\{ needs\.reuse\.outputs\.run-id \}\}/);
assert.match(aggregate,/Confirm inherited proof and required result files/);
assert.match(aggregate,/MEASURE_RESULT" == "skipped" && "\$MISSES" == "0"/,'measure may only be skipped when plan restored all 24 results');
assert.match(aggregate,/Validate all 24 raw partition results/);
assert.equal(targets.length * rawPartitions.length, 24);
assert.match(aggregate,/for target in BattleCats YWP TsumTsum/);
assert.match(aggregate,/accuracy-part-\$\{target\}-core\.json/);
assert.match(aggregate,/accuracy-part-\$\{target\}-pinpoint\.json/);
assert.match(aggregate,/for shard in 0 1 2 3/);
assert.match(aggregate,/accuracy-part-\$\{target\}-pseudoc-\$\{shard\}\.json/);
assert.match(aggregate,/accuracy-pseudoc-shard-merge\.mjs/);
assert.match(aggregate,/accuracy-merge\.mjs/);
assert.match(aggregate,/node tests\/accuracy-gate\.mjs/);
assert.match(aggregate,/name:\s*Matcher scaling regression[\s\S]*issue-500-matcher-budget\.mjs/);
assert.match(aggregate,/name:\s*Core tests for standalone manual validation[\s\S]*github\.event_name == 'workflow_dispatch'[\s\S]*npm test/,
  'manual release validation must retain the broad core test suite');
assert.match(aggregate,/name:\s*Install dependencies for standalone manual validation[\s\S]*github\.event_name == 'workflow_dispatch'[\s\S]*npm ci[\s\S]*playwright install --with-deps chromium webkit[\s\S]*clang-18 lld-18 llvm-18[\s\S]*LD_LLD=\/usr\/bin\/ld\.lld-18[\s\S]*name:\s*Core tests for standalone manual validation/,
  'manual release validation must install dependencies (esbuild) the Chromium/WebKit browsers and the frozen LLVM 18 toolchain before npm test');
assert.match(aggregate,/name:\s*Syntax lint[\s\S]*npm run lint/);
assert.doesNotMatch(workflow,/^  pull_request:/m,'cross-binary accuracy stays manual/push-only under CI development-mode policy');
assert.match(workflow,/cancel-in-progress:\s*true/);

// --- Cache key soundness: never exclude code the partition can load --------
const root=process.cwd();
const byFeature=featureEntryModules(root);
for(const partition of rawPartitions) for(const feature of partitions[partition]) assert.ok(byFeature.has(feature),`feature ${feature} must be declared in the scorer`);
for(const partition of rawPartitions){
  const files=new Set(partitionFiles(root,partition));
  assert.ok(files.has('tests/accuracy-partitions.json'));
  assert.ok(files.has('scripts/accuracy-partition-cache-key.mjs'));
  assert.ok(!files.has('.github/workflows/cross-binary-accuracy.yml'),'topology-only workflow edits must not invalidate result caches');
  for(const runtime of ['capstone.js','capstone.wasm','package-lock.json','wasm/hex_engine.wasm']) assert.ok(files.has(runtime),`${partition} key must cover ${runtime}`);
  const entries=['tests/accuracy.mjs','tests/accuracy-base.mjs','tests/harness.mjs','js/worker.js',...partitions[partition].flatMap((f)=>byFeature.get(f))];
  if(partition.startsWith('pinpoint')) entries.push('tests/accuracy-pinpoint-shard-worker.mjs');
  if(partition.startsWith('pseudoc-')) entries.push('tests/accuracy-pseudoc-parallel.mjs','tests/accuracy-pseudoc-worker.mjs');
  for(const file of staticDependencyClosure(root,entries)) assert.ok(files.has(file),`${partition} key misses loaded dependency ${file}`);
}
const coreFiles=new Set(partitionFiles(root,'core'));
const pinpointFiles=new Set(partitionFiles(root,'pinpoint'));
assert.ok(pinpointFiles.has('js/pinpoint.js')&&pinpointFiles.has('tests/accuracy-pinpoint-shard-worker.mjs'),'pinpoint exact cache must include its implementation and worker');
assert.ok(!coreFiles.has('js/pinpoint.js'),'core does not load Pinpoint, so Pinpoint-only edits keep the core cache');
assert.ok([...coreFiles].some((f)=>f.startsWith('js/decompiler/')&&!pinpointFiles.has(f)),'pinpoint keeps excluding decompiler files it cannot load (precision retained)');
assert.ok(pinpointFiles.has('js/decompiler/semantic-core.js'),'decompiler modules that Pinpoint imports invalidate its cache (previously excluded: stale-cache bug)');
const digests=rawPartitions.map((partition)=>partitionDigest(root,partition));
assert.equal(new Set(digests).size,rawPartitions.length,'feature/shard/worker contracts require distinct exact keys');

// --- Trigger paths: one list for push and PR dispatch, covering every input --
const patterns=accuracyTriggerPatterns(root);
assert.ok(patterns.includes('tests/accuracy-partitions.json'),'#9195: partition contract changes must trigger CI');
assert.ok(patterns.includes('wasm/hex_engine.wasm'));
for(const partition of rawPartitions){
  for(const file of partitionFiles(root,partition)){
    if(file==='package.json'||file.startsWith('tests/oracle')) continue; // listed explicitly below
    assert.ok(matchesTrigger(file,patterns),`${file} feeds ${partition} but would not trigger Cross-binary accuracy`);
  }
}
for(const file of ['package.json','tests/oracle.py','scripts/accuracy-plan.mjs']) assert.ok(matchesTrigger(file,patterns),file);
assert.ok(!matchesTrigger('js/ai/provider.js',patterns)&&!matchesTrigger('js/userscript/loader.js',patterns),'unrelated trees stay excluded');
assert.ok(!fs.existsSync('.github/workflows/cross-binary-accuracy-pr-dispatch.yml'),'the separate path-filtered dispatcher was folded into pr-fast-gate');
const dispatch=section(fastGate,'cross-binary-dispatch');
assert.match(dispatch,/needs: fast\n[\s\S]*?needs\.fast\.result == 'success'/,'accuracy starts only after the required fast gate passed');
assert.match(dispatch,/!github\.event\.pull_request\.draft/);
assert.match(dispatch,/node scripts\/accuracy-trigger-paths\.mjs --base "\$BASE_SHA" --head "\$HEAD_SHA"/);
assert.match(dispatch,/actions: write/);
assert.match(dispatch,/inputs\[pr_exact_head\]=true/);
assert.match(fastGate,/types: \[[^\]]*ready_for_review/,'leaving draft re-runs the gate and dispatches accuracy');

{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'accuracy-review-'));
  try {
    fs.mkdirSync(path.join(tmp, 'js/ai'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'support'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.github/workflows'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'support/scoring.js'), 'module.exports = 1;');
    fs.writeFileSync(path.join(tmp, 'js/ai/runtime.js'), 'export const v = 1;');
    fs.symlinkSync('ai', path.join(tmp, 'js/zAlias'), 'dir');
    fs.writeFileSync(path.join(tmp, 'js/worker.js'), "require('../support/scoring'); import './zAlias/runtime.js';");
    const closure = staticDependencyClosure(tmp, ['js/worker.js']);
    assert.ok(closure.has('support/scoring.js'));
    assert.ok(partitionFiles(tmp, 'core').includes('js/zAlias/runtime.js'));
    const first = partitionDigest(tmp, 'core');
    fs.writeFileSync(path.join(tmp, 'js/ai/runtime.js'), 'export const v = 2;');
    assert.notEqual(partitionDigest(tmp, 'core'), first);
    const workflowPath = path.join(tmp, '.github/workflows/cross-binary-accuracy.yml');
    fs.writeFileSync(workflowPath, "on:\n  push:\n    paths:\n      - 'js/**'\n      - \"package-lock.json\"\n      - 'tests/**'\npermissions:\n");
    assert.deepEqual(accuracyTriggerPatterns(tmp), ['js/**', 'package-lock.json', 'tests/**']);
    fs.writeFileSync(workflowPath, "on:\n  push:\n    paths:\n      - 'js/**'\n      - [bad]\n");
    assert.throws(() => accuracyTriggerPatterns(tmp), /unsupported/);
    assert.ok(matchesTrigger('js/core/café.js', ['js/**']));
    assert.ok(matchesTrigger('js/core/a\nb.js', ['js/**']));
  } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
}
console.log('issue #3123 cross-binary plan/measure/aggregate topology and cache-key soundness regression: PASS');
