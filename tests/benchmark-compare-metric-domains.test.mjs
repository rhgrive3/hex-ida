import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = path.join(root, 'tests', 'benchmark-baseline.json');
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-benchmark-domain-'));

function run(args) {
  return spawnSync(process.execPath, [path.join(root, 'tools', 'benchmark', 'compare.mjs'), `--baseline=${baselinePath}`, ...args], {
    cwd: root,
    encoding: 'utf8',
  });
}

function write(name, value) {
  const target = path.join(temp, name);
  fs.writeFileSync(target, `${JSON.stringify(value)}\n`);
  return target;
}

try {
  const expectedCompiler = baseline.observations.compilerTruth;
  const validCompiler = {
    completeness: 'complete',
    expectedCases: 1,
    executed: 1,
    semanticMismatches: expectedCompiler.semanticMismatches,
    semanticUnverified: expectedCompiler.semanticUnverified,
    decompilerSemanticRegressions: expectedCompiler.decompilerSemanticRegressions,
    ghidra: {
      status: 'ok',
      parsed: expectedCompiler.ghidra.parsed,
      expected: expectedCompiler.ghidra.expected,
    },
  };
  const validCompilerPath = write('compiler-valid.json', validCompiler);
  assert.equal(run([`--compiler-truth=${validCompilerPath}`]).status, 0, 'valid compiler-truth report must remain accepted');

  const negativeCountPath = write('compiler-negative.json', { ...validCompiler, semanticMismatches: -1 });
  const negativeCount = run([`--compiler-truth=${negativeCountPath}`]);
  assert.equal(negativeCount.status, 1, 'negative compiler-truth counts must fail closed');
  assert.match(negativeCount.stdout, /FAIL semantic mismatches:/);

  const fractionalCountPath = write('compiler-fractional.json', { ...validCompiler, semanticUnverified: 0.5 });
  assert.equal(run([`--compiler-truth=${fractionalCountPath}`]).status, 1, 'fractional compiler-truth counts must fail closed');

  const accuracyTargets = {};
  for (const [target, expected] of Object.entries(baseline.observations.accuracy.targets)) {
    const fixtureKey = target === 'BattleCats' ? 'battlecats' : target;
    accuracyTargets[target] = {
      fixture: baseline.fixtures[fixtureKey],
      functionStartPrecision: expected.functionStartPrecision,
      functionStartRecall: expected.functionStartRecall,
      featureScores: { ...expected.featureFloors },
    };
  }
  const validAccuracy = { completeness: 'complete', targets: accuracyTargets };
  const validAccuracyPath = write('accuracy-valid.json', validAccuracy);
  assert.equal(run([`--accuracy=${validAccuracyPath}`]).status, 0, 'valid accuracy report must remain accepted');

  const target = Object.keys(accuracyTargets)[0];
  const feature = Object.keys(accuracyTargets[target].featureScores)[0];
  assert.ok(target && feature, 'baseline must contain at least one accuracy feature');
  const invalidAccuracy = structuredClone(validAccuracy);
  invalidAccuracy.targets[target].featureScores[feature] = 2;
  const overOnePath = write('accuracy-over-one.json', invalidAccuracy);
  const overOne = run([`--accuracy=${overOnePath}`]);
  assert.equal(overOne.status, 1, 'accuracy ratios above one must fail closed');
  assert.match(overOne.stdout, new RegExp(`FAIL ${target} ${feature}:`));

  // PERF-SETUP-COUNTS: run the actual reporter then exercise the comparison CLI
  // with small deterministic arithmetic records. Never measure game binaries.
  const report = name => path.join(temp, name);
  const smoke = spawnSync(process.execPath, [path.join(root,'tools/validation/performance-local/benchmark.mjs'),
    root, report('smoke.json'), '--setup-only'], {encoding:'utf8', timeout:60000});
  assert.equal(smoke.status, 0, smoke.stderr);
  const measured = JSON.parse(fs.readFileSync(report('smoke.json'),'utf8'));
  assert.equal(measured.mode,'setup-only');
  assert.ok(measured.results.length > 0);
  assert.ok(measured.results.every(row => row.iterations === 1 && row.repetitions === 1 && row.samplesMs.length === 1));
  const env = {cpu:'test', arch:'test', node:'test', platform:'test'};
  const digest = 'a'.repeat(64);
  const manifest = {sha256:digest};
  const canonical = {profile:{performance:{repetitions:1}}, metadata:{...env, v8:'test', corpusSha256:digest, profileSha256:digest,
    canonicalApi:'arithmetic', sourceManifest:manifest, maxRssKiB:10}, result:{procedureVersion:1,
    repetitions:1, aggregate:'median', publishedLedgers:[], runs:[[{id:'sum'}]],
    coldActiveFunctionMs:{samples:[1],medianMs:1}}, summaries:[{inputs:1,successful:1,failures:[],semantic:0,publishedLedgers:0}]};
  const captureKeys = ['semanticAst','types','evidence','phase8','pseudocode','sourceMap'];
  const fields = Object.fromEntries(captureKeys.map(k => [k,{present:false,bytes:0,sha256:null}]));
  const values = Object.fromEntries(captureKeys.map(k => [k,null]));
  const records = [false,true].map(phase8Optimize => ({id:'sum', phase8Optimize, fields}));
  const zipRecords = (rows, vals) => gzipSync(rows.map(row => JSON.stringify({...row,values:vals})).join('\n')+'\n');
  const row = {name:'add', iterations:100, warmupIterations:5, repetitions:7,
    outputSha256:digest, samplesMs:[1,1,1,1,1,1,1]};
  const micro = {mode:'timed', sourceManifest:manifest,...env, results:[row]};
  const variants = ['baseline','candidate'];
  const putRounds = mutate => {
    for (const variant of variants) for (const round of [1,2]) {
      const doc = structuredClone(micro);
      mutate(doc,round,variant);
      write(variant+'-micro-round'+round+'.json',doc);
    }
  };
  for (const variant of variants) {
    write(variant+'-canonical.json',canonical);
    write(variant+'-capture-hashes.json',{metadata:{sourceManifest:manifest},records});
    fs.writeFileSync(report(variant+'-capture.jsonl.gz'),zipRecords(records,values));
  }
  const compare = () => spawnSync('python3',[path.join(root,'tools/validation/performance-local/compare-results.py'), temp],
    {encoding:'utf8', timeout:15000});
  for (const mutate of [() => {}, doc => {delete doc.mode;}]) {
    putRounds(mutate);
    const ok = compare(); assert.equal(ok.status,0,ok.stderr);
    assert.match(ok.stdout,/micro output hashes across four reports/);
    assert.equal(JSON.parse(fs.readFileSync(report('comparison.json'),'utf8')).micro[0].samplesPerVariant,14);
  }
  // REG-COMPARE-PUBLISH (#10282): a partial write must leave the previous
  // report intact and remove any staging file, even on a full filesystem.
  const interrupted = spawnSync('python3', ['-c', `
import pathlib, runpy, sys, tempfile
publish = runpy.run_path(sys.argv[1])['publish_comparison']
with tempfile.TemporaryDirectory() as folder:
    out = pathlib.Path(folder) / 'comparison.json'
    out.write_text('previous')
    def fail():
        yield 'partial'
        raise OSError('disk full')
    try:
        publish(out, fail())
    except OSError as exc:
        assert str(exc) == 'disk full'
    else:
        raise AssertionError('write error was lost')
    assert out.read_text() == 'previous'
    assert list(out.parent.iterdir()) == [out]
`, path.join(root,'tools/validation/performance-local/compare-results.py')], {encoding:'utf8', timeout:15000});
  assert.equal(interrupted.status, 0, interrupted.stderr);
  // REG-PERF-CAPTURE-COVERAGE: two identically incomplete variants are still invalid.
  const invalidCaptures = {
    'duplicate': /duplicate canonical case/, 'drift': /case set changed/,
    'missing fields': /incomplete captured fields/, 'missing values': /incomplete captured fields/,
    'numeric phase':/invalid capture mode/, 'one numeric phase':/invalid capture mode/,
    'numeric index only':/invalid capture mode/, 'numeric present':/invalid captured field descriptor/,
    'empty presence':/invalid captured field descriptor/, 'boolean bytes':/invalid captured field descriptor/,
    'empty summary':/missing run summary/, 'false count':/summary count differs/,
    'profile mismatch':/profile repetition count differs/, 'profile absent':/profile repetition count differs/,
    'boolean profile count':/profile repetition count differs/,
    'inflated semantic':/summary count differs/, 'negative ledgers':/summary count differs/,
    'boolean failure':/invalid failed capture/, 'unwitnessed failure':/invalid failed capture/,
  };
  for (const [mutation, expected] of Object.entries(invalidCaptures)) {
    const c=structuredClone(canonical), r=structuredClone(records), v=structuredClone(values);
    if (mutation === 'profile mismatch') c.profile.performance.repetitions=17;
    if (mutation === 'profile absent') delete c.profile.performance;
    if (mutation === 'boolean profile count') c.profile.performance.repetitions=true;
    if (mutation === 'empty summary') c.summaries=[];
    if (mutation === 'inflated semantic') c.summaries[0].semantic=99;
    if (mutation === 'negative ledgers') c.summaries[0].publishedLedgers=-1;
    if (mutation === 'boolean failure' || mutation === 'unwitnessed failure') {
      r[0].failure = mutation === 'boolean failure' ? true : 'stopped';
    }
    if (mutation === 'false count') c.summaries[0].successful=0;
    if (mutation === 'duplicate') c.result.runs[0].push({id:'sum'});
    if (mutation === 'drift') {
      c.result.runs.push([{id:'sub'}]); c.result.repetitions++; c.profile.performance.repetitions++;
      c.result.coldActiveFunctionMs.samples.push(1); c.summaries.push(structuredClone(c.summaries[0]));
    }
    if (mutation === 'missing fields') for (const item of r) item.fields={};
    if (mutation === 'missing values') delete v.sourceMap;
    if (mutation === 'numeric phase') r[0].phase8Optimize=0;
    for (const variant of variants) {
      const index = structuredClone(r), payload = structuredClone(r);
      if (variant === 'candidate' && ['one numeric phase','numeric index only'].includes(mutation))
        index[0].phase8Optimize=0;
      if (variant === 'candidate' && mutation === 'one numeric phase') payload[0].phase8Optimize=0;
      if (variant === 'candidate' && mutation === 'numeric present') index[0].fields.sourceMap.present=0;
      if (mutation === 'empty presence') index[0].fields.sourceMap.present=[];
      if (mutation === 'boolean bytes') payload[0].fields.sourceMap.bytes=false;
      write(variant+'-canonical.json',c);
      write(variant+'-capture-hashes.json',{metadata:{sourceManifest:manifest},records:index});
      fs.writeFileSync(report(variant+'-capture.jsonl.gz'),zipRecords(payload,v));
    }
    const bad=compare(); assert.equal(bad.status,1,mutation);
    assert.match(bad.stderr,expected,mutation);
  }
  for (const variant of variants) {
    write(variant+'-canonical.json',canonical);
    write(variant+'-capture-hashes.json',{metadata:{sourceManifest:manifest},records});
    fs.writeFileSync(report(variant+'-capture.jsonl.gz'),zipRecords(records,values));
  }
  // A producer-attested failure remains a counted failure, not a missing payload.
  const failed=records.map(({id,phase8Optimize})=>({id,phase8Optimize,failure:'ended',observation:{id,failure:'ended'}}));
  for (const variant of variants) {
    write(variant+'-capture-hashes.json',{metadata:{sourceManifest:manifest},records:failed});
    fs.writeFileSync(report(variant+'-capture.jsonl.gz'),zipRecords(failed,{}));
  }
  const failedOK=compare(); assert.equal(failedOK.status,0,failedOK.stderr);
  assert.equal(JSON.parse(fs.readFileSync(report('comparison.json'),'utf8')).capture.unchangedFailures,2);
  for (const variant of variants) {
    write(variant+'-capture-hashes.json',{metadata:{sourceManifest:manifest},records});
    fs.writeFileSync(report(variant+'-capture.jsonl.gz'),zipRecords(records,values));
  }
  // Treat each variant independently, even when both have plausible metadata.
  putRounds(() => {});
  const canon = JSON.parse(fs.readFileSync(report('candidate-canonical.json'),'utf8'));
  for (const [mutate,reason] of [
    [d=>{d.result.coldActiveFunctionMs.samples=[];}, /invalid canonical samples/],
    [d=>{d.result.coldActiveFunctionMs.samples=[false];}, /invalid canonical samples/],
    [d=>{d.result.coldActiveFunctionMs.samples=[-1];}, /invalid canonical samples/],
    [d=>{d.result.coldActiveFunctionMs.medianMs=0;}, /invalid canonical median/],
    [d=>{d.result.coldActiveFunctionMs.medianMs=1.001;}, /median differs/],
    [d=>{d.result.coldActiveFunctionMs={samples:[0],medianMs:Number.MIN_VALUE};},
      /Out of range float values/],
    [d=>{d.metadata.maxRssKiB=-1;}, /invalid canonical peak RSS/],
    [d=>{d.metadata.maxRssKiB=true;}, /invalid canonical peak RSS/],
  ]) {
    const bad = structuredClone(canon); mutate(bad); write('candidate-canonical.json',bad);
    const actual = compare(); assert.equal(actual.status,1); assert.match(actual.stderr,reason);
  }
  const rounded = structuredClone(canon); rounded.result.coldActiveFunctionMs.medianMs=1.00049;
  write('candidate-canonical.json',rounded);
  const accepted = compare(); assert.equal(accepted.status,0,accepted.stderr);
  write('candidate-canonical.json',canon);
  for (const [mutate,reason] of [
    [doc => {doc.mode='setup-only';}, /micro mode/],
    [doc => {delete doc.mode;doc.results[0].repetitions=1;doc.results[0].samplesMs=[1];}, /seven timed/],
    [(doc,r) => {doc.results[0].samplesMs = Array(r === 1 ? 6 : 8).fill(1);}, /missing micro sample/],
    [doc => {doc.results[0].samplesMs[0]=true;}, /invalid micro sample/],
    [doc => {doc.results[0].samplesMs[0]=-1;}, /invalid micro sample/],
    [doc => {doc.results[0].samplesMs.fill(0);}, /no positive median/],
    [doc => {doc.results[0].iterations=0;}, /invalid timed iteration/],
    [doc => {doc.results[0].warmupIterations=0;}, /invalid warmup count/],
    [doc => {doc.results[0].warmupIterations=true;}, /invalid warmup count/],
    [doc => {doc.results[0].outputSha256=null;}, /invalid output SHA/],
    [doc => {doc.results[0].outputSha256='';}, /invalid output SHA/],
  ]) {
    putRounds(mutate); const bad = compare();
    assert.equal(bad.status,1); assert.match(bad.stderr,reason);
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log('[benchmark] metric-domain validation tests passed');
