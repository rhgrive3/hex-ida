import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { evaluateTypecheckRatchet } from '../tools/validation/typecheck-ratchet.mjs';
import { validateMergedReceipts } from '../tools/validation/reexec/run-exebench.mjs';
import { conditionHolds } from '../tools/validation/machine-effects/independent-oracle.mjs';
import { runCorpus } from '../tools/validation/machine-effects/oracle-runner.mjs';
import { createCorpus, createCorpusCaseFromFixture } from '../tools/validation/machine-effects/oracle-corpus.mjs';
import { analyzeArchitectureNeutralSource } from '../tools/validation/semantic-v2/architecture-neutrality.mjs';
import { verifySsaCase } from '../tools/validation/semantic-v2/ssa-oracle.mjs';
import { architectureBoundaryViolations } from '../tools/validation/phase8/metrics.mjs';
import { scoreMemoryLinks } from '../tools/validation/phase7/scoring.mjs';
import { computeFleissKappa } from '../tools/validation/ida-supremacy/blind200-aggregate.mjs';
import { sanitizeDecompiledCode } from '../tools/validation/ida-supremacy/blind200-lib.mjs';
import { evaluateAllMetricRegressions } from '../tools/validation/ida-view/gate.mjs';
import { structuralReadabilityMetrics } from '../tools/validation/public-benchmark/metrics.mjs';
import { compareCase } from '../tools/validation/public-benchmark/compare.mjs';
import { runFreshBenchmark } from '../tools/validation/public-benchmark/run-fresh.mjs';
import { classifyArm64Insn } from '../tools/hexsig/build-glibc-arm64-struct.mjs';
import { toPercent, extractCiMetrics } from '../scripts/verify-refine-metrics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('A06-08: build-userscript.mjs strips ./wasm/hex_engine.wasm preload tag', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/build-userscript.mjs'), 'utf8');
  assert.ok(src.includes('rel="preload"') && src.includes('hex_engine\\.wasm'));
});

test('A06-XV05: aggregate-round.mjs guards empty byCompilerOpt against Math.min() === Infinity', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tools/validation/ida-supremacy/aggregate-round.mjs'), 'utf8');
  assert.match(src, /bucketCompleteRates\.length\s*>\s*0\s*\?\s*Math\.min\(\.\.\.bucketCompleteRates\)\s*:\s*0/);
});

test('A09-12: bainary-test-audit.yml binds workflow_dispatch inputs via env: with validation', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github/workflows/bainary-test-audit.yml'), 'utf8');
  assert.doesNotMatch(yml, /RAW="\$\{\{\s*inputs\.seed\s*\}\}"/);
  assert.doesNotMatch(yml, /--count="\$\{\{\s*inputs\.count/);
  assert.doesNotMatch(yml, /--seed="\$\{\{\s*needs\.prepare-seed\.outputs\.seed/);
  assert.match(yml, /INPUT_SEED:\s*\$\{\{\s*inputs\.seed\s*\}\}/);
  assert.match(yml, /INPUT_COUNT:\s*\$\{\{\s*inputs\.count/);
  assert.match(yml, /PREPARED_SEED:\s*\$\{\{\s*needs\.prepare-seed\.outputs\.seed\s*\}\}/);
});

test('A10-03: typecheck-ratchet rejects @ts-nocheck on existing baseline files and fails closed on abnormal tsc exit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-lane10-tc-'));
  try {
    const fileRel = 'js/example.js';
    fs.mkdirSync(path.join(tmp, 'js'), { recursive: true });
    fs.writeFileSync(path.join(tmp, fileRel), '// @ts-nocheck\nexport const x = 1;\n');
    const res = evaluateTypecheckRatchet({
      repoRoot: tmp,
      targetFiles: [fileRel],
      baseline: { files: { [fileRel]: 5 } },
      errorCounts: new Map(),
      globalErrors: [],
    });
    assert.equal(res.ok, false);
    assert.ok(res.globalErrors.some((e) => e.includes('@ts-nocheck')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // When tsc is unavailable/fails without diagnostics, --run must exit non-zero
  const run = spawnSync(process.execPath, [path.join(ROOT, 'tools/validation/typecheck-ratchet.mjs'), '--run', '--config', 'nonexistent-tsconfig-for-test.json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
});

test('A10-04: accuracy-partition-cache-key.mjs and cross-binary-accuracy.yml include wasm/hex_engine.wasm', () => {
  const keySrc = fs.readFileSync(path.join(ROOT, 'scripts/accuracy-partition-cache-key.mjs'), 'utf8');
  const ymlSrc = fs.readFileSync(path.join(ROOT, '.github/workflows/cross-binary-accuracy.yml'), 'utf8');
  assert.ok(keySrc.includes("'wasm/hex_engine.wasm'"));
  assert.ok(ymlSrc.includes("'wasm/hex_engine.wasm'"));
});

test('A10-06: run-exebench validateMergedReceipts fails closed when corpusSha256 is missing', () => {
  const gitObj = { sha: 'b'.repeat(40), dirty: false };
  assert.throws(() => validateMergedReceipts(
    [{ id: 'case1-O2', opt: 'O2', provenance: { git: gitObj } }],
    { tasks: [{ id: 'case1' }], opt: 'O2', expectedGit: gitObj, expectedCorpusSha256: 'a'.repeat(64) },
  ), /corpusSha256 mismatch/);
});

test('A10-07 & A10-08: independent-oracle NV returns true & oracle-runner does not return exact/equivalent on gaps', () => {
  for (let nzcv = 0; nzcv < 16; nzcv++) {
    assert.equal(conditionHolds(nzcv, 'nv'), true);
  }
  const src = fs.readFileSync(path.join(ROOT, 'tools/validation/machine-effects/oracle-runner.mjs'), 'utf8');
  assert.match(src, /gaps\s*>\s*0\s*\?\s*'unavailable'\s*:\s*'exact\/equivalent'/);
});

test('A10-09 & A10-23: run-fresh fails on MISSING/NaN watchdogGraceMs and run-fresh-case isolates non-zero exits', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-lane10-fresh-'));
  try {
    const manifestPath = path.join(tmp, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      schema: 'hex-public-benchmark-manifest/v1',
      suite: 'repro',
      cases: [{
        id: 'missing_case',
        binary: 'does-not-exist.bin',
        binarySha256: '0'.repeat(64),
        reference: { path: 'ref.c', sha256: '0'.repeat(64) },
      }],
    }));
    await assert.rejects(() => runFreshBenchmark({
      args: ['--manifest', manifestPath, '--output', path.join(tmp, 'out'), '--watchdog-grace-ms', 'notanumber'],
      cwd: tmp,
      log: () => {},
      sourceIdentityFn: () => ({ identity: 'test-src' }),
    }), /watchdog-grace-invalid/);

    const missingRes = await runFreshBenchmark({
      args: ['--manifest', manifestPath, '--output', path.join(tmp, 'out2')],
      cwd: tmp,
      log: () => {},
      sourceIdentityFn: () => ({ identity: 'test-src' }),
    });
    assert.equal(missingRes.exitCode, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const caseSrc = fs.readFileSync(path.join(ROOT, 'tools/validation/public-benchmark/run-fresh-case.mjs'), 'utf8');
  assert.match(caseSrc, /nonZeroExit/);
});

test('A10-10: verify-refine-metrics toPercent & extractCiMetrics handle percent strings and ratio vs percent fields accurately', () => {
  assert.equal(toPercent('1.0%'), 1.0);
  assert.equal(toPercent('0.5%'), 0.5);
  assert.equal(toPercent(0.5, { isRatio: false }), 0.5);
  assert.equal(toPercent(0.5, { isRatio: true }), 50);
  assert.equal(toPercent(1.0, { isRatio: false }), 1.0);
  assert.equal(toPercent(1.0, { isRatio: true }), 100);
  const fromPercent = extractCiMetrics({ metrics: { completeRate: 1.0, minBucketCompleteRate: '0.5%' } });
  assert.equal(fromPercent.completeRate, 1.0);
  assert.equal(fromPercent.minBucketCompleteRate, 0.5);
  const fromRatio = extractCiMetrics({ derived: { completeRate: 0.9929, minCompilerOptCompleteRate: 0.95 } });
  assert.equal(fromRatio.completeRate, 99.29);
  assert.equal(fromRatio.minBucketCompleteRate, 95);
});

test('A10-11: build-glibc-arm64-struct classifies LDR (literal) as 9 (LDR), not 8 (STR)', () => {
  assert.equal(classifyArm64Insn(0x58000080), 9); // LDR x0, #0x10
  assert.equal(classifyArm64Insn(0x18000080), 9); // LDR w0, #0x10
  assert.equal(classifyArm64Insn(0xf9000000), 8); // STR x0, [x0]
});

test('A10-12: no ownership lane entry point has a || echo false-PASS', () => {
  for (const file of ['.circleci/config.yml', 'scripts/ci/lanes/phase-ownership.sh', '.github/workflows/phase7-ownership.yml', '.github/workflows/phase8-ownership.yml']) {
    const cfg = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.doesNotMatch(cfg, /ownership\.(?:mjs|sh)[^\n]*\|\|\s*(?:echo|true)/);
    assert.doesNotMatch(cfg, /"\$validator"[^\n]*\|\|/);
  }
});

test('A10-13: architecture-neutrality detects register/flag leaks in hyphenated subtraction expressions', () => {
  const violations = analyzeArchitectureNeutralSource(
    'export function f(s) { return s.x0-1 + s.rax-2 + (s.nzcv-0); }',
    'js/semantics/ssa/leak.js',
  );
  assert.ok(violations.length >= 3, `expected >= 3 violations, got ${violations.length}`);
});

test('A10-14: phase8 architectureBoundaryViolations is not silenced by // or /* inside string literals', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-lane10-p8-'));
  try {
    fs.writeFileSync(path.join(tmp, 'leak.js'), 'const url = "https://example.com"; const a = x0;\nconst glob = "/*";\nconst b = rax + nzcv;\n');
    const viols = architectureBoundaryViolations(tmp);
    assert.ok(viols.length >= 2, `expected >= 2 violations, got ${viols.length}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A10-15: ssa-oracle enforces dominance for phi definitions used in non-dominated blocks', () => {
  const res = verifySsaCase(
    {
      name: 'phi-does-not-dominate-use',
      cfg: {
        entryBlockId: 'entry',
        blocks: [
          { id: 'entry', predecessors: [], successors: ['left', 'right'] },
          { id: 'left', predecessors: ['entry'], successors: [] },
          { id: 'right', predecessors: ['entry'], successors: [] },
        ],
      },
      expected: {
        definitions: [{ variableKey: 'v', blockId: 'left', kind: 'phi', incoming: [] }],
        uses: [{ variableKey: 'v', sourceEntityId: 'use-in-right', reachingBlockId: 'left', reachingKind: 'phi' }],
        dominance: [],
      },
    },
    {
      definitions: [{ definitionId: 'd1', valueId: 'v1', variableKey: 'v', blockId: 'left', kind: 'phi', incoming: [] }],
      uses: [{ useId: 'u1', sourceEntityId: 'use-in-right', valueId: 'v1', blockId: 'right' }],
      useDefLinks: [{ useId: 'u1', valueId: 'v1', definitionId: 'd1' }],
      defUseLinks: [{ definitionId: 'd1', valueId: 'v1', useIds: ['u1'] }],
    },
  );
  assert.equal(res.passed, false);
  assert.ok(res.errors.some((e) => e.includes('does not dominate')));
});

test('A10-16: phase7 scoreMemoryLinks does not reward missing memory uses as blockedCorrect', () => {
  const res = scoreMemoryLinks({
    queries: [{ id: 'q1', fixture: 'f1', load: 'load_1', truth: 'blocked' }],
    buildWith: () => ({ ir: { nodes: [{ id: 'load_1' }] }, memorySsa: { uses: [] } }),
  });
  assert.equal(res.blockedCorrect, 0);
});

test('A10-18: computeFleissKappa uses modal k rather than first element length', () => {
  // First subject has k=2, next 3 subjects have k=3 (modal k=3, perfect agreement -> 1)
  const k = computeFleissKappa([
    ['hex', 'ida'],
    ['hex', 'hex', 'hex'],
    ['ida', 'ida', 'ida'],
    ['tie', 'tie', 'tie'],
  ]);
  assert.equal(k, 1);
});

test('A10-19: ida-view/gate evaluateAllMetricRegressions fails closed on empty input', () => {
  const res = evaluateAllMetricRegressions([]);
  assert.equal(res.pass, false);
});

test('A10-20 & A10-21: run-stripped-analysis-bench handles rec.error / empty merge & libc-hexsig keeps GLOBAL over WEAK', () => {
  const benchSrc = fs.readFileSync(path.join(ROOT, 'tools/validation/analysis-bench/run-stripped-analysis-bench.mjs'), 'utf8');
  assert.match(benchSrc, /No case receipt JSON files found/);
  assert.match(benchSrc, /rec\.error/);
  assert.match(benchSrc, /finally\s*\{\s*await rm\(workDir/);
  const hexsigSrc = fs.readFileSync(path.join(ROOT, 'tools/validation/analysis-bench/libc-hexsig.mjs'), 'utf8');
  assert.match(hexsigSrc, /e\.bind === prev\.bind && e\.tailLen > prev\.tailLen/);
});

test('A10-22: blind200-lib preserves static function signatures in strip-preamble mode', () => {
  const out = sanitizeDecompiledCode('/* header */\nstatic int helper(int a) {\n  return a + 1;\n}', { mode: 'strip-preamble' });
  assert.match(out, /^static int helper\(int a\)/);
});

test('A10-24: public-benchmark/metrics avoids false casts on params/mul & compare caps idaCoverage <= 1', () => {
  const m = structuralReadabilityMetrics('int compute(int a, long b, char *buf) {\n  int v0 = (a * b);\n  void *fp = buf;\n  return v0 + (fp != 0);\n}');
  assert.equal(m.castCount, 0);
  assert.equal(m.registerLeakLines, 0);
  const leakM = structuralReadabilityMetrics('int f() { return x0 + rax; }');
  assert.equal(leakM.registerLeakLines, 1);
  const realCast = structuralReadabilityMetrics('int f(long a) { return (int)a + *(char *)a; }');
  assert.equal(realCast.castCount, 2);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-lane10-cmp-'));
  try {
    const refPath = path.join(tmp, 'ref.c');
    fs.writeFileSync(refPath, '/* Function: f @ 0x1000 */\nint f(){return 1;}\n/* Function: f_dup @ 0x1000 */\nint f(){return 1;}\n');
    const cmp = compareCase({
      caseEntry: { id: 'c1', reference: { path: 'ref.c' } },
      hexResult: { functions: [{ address: '0x1000', name: 'f', state: 'PASS', pseudocode: 'int f(){return 1;}' }] },
      suiteRoot: tmp,
    });
    assert.ok(cmp.idaCoverage <= 1.0, `idaCoverage should be <= 1.0, got ${cmp.idaCoverage}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('A10-25, A10-26, A10-27, A10-30: run-ida jobs guard, phase verify fail-closed, swift_slowAlloc void *, gate-e-corpora parity guard', () => {
  const runIda = fs.readFileSync(path.join(ROOT, 'tools/validation/reexec/run-ida.mjs'), 'utf8');
  assert.match(runIda, /!Number\.isSafeInteger\(jobs\)\s*\|\|\s*jobs\s*<\s*1/);
  for (const p of [
    'tools/validation/phase7/verify.mjs',
    'tools/validation/phase8/verify.mjs',
    'tools/validation/phase9/verify.mjs',
    'tools/validation/phase11/verify.mjs',
  ]) {
    const s = fs.readFileSync(path.join(ROOT, p), 'utf8');
    assert.match(s, /git-status-failed/, `${p} should fail closed on git status failure`);
  }
  const tilSrc = fs.readFileSync(path.join(ROOT, 'scripts/build-til-hub.mjs'), 'utf8');
  assert.match(tilSrc, /void \*swift_slowAlloc\(size_t bytes, size_t alignMask\);/);
  const gateESrc = fs.readFileSync(path.join(ROOT, 'tools/validation/public-benchmark/gate-e-corpora.mjs'), 'utf8');
  assert.match(gateESrc, /wNode !== undefined && jNode !== undefined/);
});

test('I-05: both directive types fail the TypeScript ratchet even without TSC errors', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ts-directives-'));
  try {
    const pathA = 'old.js';
    const pathB = 'new.js';
    const args = { repoRoot: tmp, targetFiles: [pathA, pathB], baseline: { files: { [pathA]: 0 } }, errorCounts: new Map() };
    fs.writeFileSync(path.join(tmp, pathA), 'export const a = 1;\n/// @ts-ignore\nvoid a;\n');
    fs.writeFileSync(path.join(tmp, pathB), '// @ts-check\n/* descriptive text\n * @ts-expect-error */\nexport const b = 2;\n');
    const result = evaluateTypecheckRatchet(args);
    assert.equal(result.ok, false);
    assert.deepEqual(result.globalErrors.map((error) => error.match(/@ts-(ignore|expect-error)$/)?.[1]).sort(), ['expect-error', 'ignore']);
    for (const lastLine of ['@ts-ignore', '  / @ts-ignore', '    @ts-ignore']) {
      fs.writeFileSync(path.join(tmp, pathB), `// @ts-check\n/* description\n${lastLine} */\nexport const b = 2;\n`);
      assert.ok(evaluateTypecheckRatchet(args).globalErrors.some((error) => /^new\.js: .*@ts-ignore$/.test(error)),
        `TypeScript recognizes ${JSON.stringify(lastLine)} on the final comment line`);
    }
    fs.writeFileSync(path.join(tmp, pathA), 'export const a = "@ts-ignore is forbidden";\n');
    fs.writeFileSync(path.join(tmp, pathB), '// @ts-check\nexport const b = 2;\n');
    assert.equal(evaluateTypecheckRatchet(args).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
