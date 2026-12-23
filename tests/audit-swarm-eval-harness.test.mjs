import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  jsonEqual,
  parseJsonPreservingLargeInts,
  stringifyJsonWithBigInt,
  normalizeExpectedJson,
  validateIoPairs,
  validateMergedReceipts,
} from '../tools/validation/reexec/run-exebench.mjs';
import { evaluateGateEScorecard } from '../tools/validation/public-benchmark/gate-e-scorecard.mjs';
import {
  measureAxis3StructBitfield,
  measureAxis6HexSigDelta,
} from '../tools/validation/public-benchmark/gate-e-corpora.mjs';
import {
  IDA_SUMMARY_SCHEMA,
  buildIdaReferenceSummary,
} from '../tools/validation/reexec/run-ida.mjs';
import { gitIdentity } from '../tools/validation/reexec/run.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IDA_DIFF_PY = path.join(REPO_ROOT, 'tools/validation/public-benchmark/ida-differential.py');
const RUN_EXEBENCH_MJS = path.join(REPO_ROOT, 'tools/validation/reexec/run-exebench.mjs');
const RUN_IDA_MJS = path.join(REPO_ROOT, 'tools/validation/reexec/run-ida.mjs');

function makeFullPassingMetrics(overrides = {}) {
  const base = {
    'type-sig-propagation': {
      humanEvalExecPassRate: 1.0,
      compilerTruthMismatches: 0,
      dirtyConeSyncMs: 8.0,
      pathA2ReDecompileMs: 10.0,
      r2iPathB: 1.2,
      r2iPathA1: 1.3,
    },
    'til-sdk-resolution': {
      tilHubTop1Accuracy: 0.97,
      il2cppPartialParseRecovery: 0.995,
      headerParsePeakMb: 2.5,
      sdkBatchRecovery: 0.99,
      zipBombTraversalRejectRate: 1.0,
    },
    'struct-bitfield-union': {
      idaMacroF1: 0.86,
      idaBitfieldF1: 0.74,
      idaStructF1: 0.85,
      macroF1: 0.90,
      bitfieldF1: 0.85,
      structF1: 0.89,
      falseCertaintyRate: 0.005,
    },
    'manual-recovery': {
      deltaV2RoundTripRate: 1.0,
      undoRedoRestoreRate: 1.0,
      containerOfC11CompileFailures: 0,
    },
    'region-stackweb-asm-island': {
      hugeFuncSilentFallbacks: 0,
      stackWebSplitF1: 0.94,
      nonEscapeMisSplits: 0,
      asmIslandSsaCorruptions: 0,
    },
    'hexsig-delta-porting': {
      idaSameOptF1: 0.92,
      idaCrossOptF1: 0.52,
      sameOptF1: 0.95,
      crossOptF1: 0.76,
      crossOptFpr: 0.001,
      deltaPortAccuracy: 0.98,
    },
    'cross-func-slicing-cxx-stl': {
      sliceBudgetViolations: 0,
      stackXorStringRecall: 0.95,
      stackXorStringFpr: 0.0,
      copyFindBarZeroDiffRate: 1.0,
      stlMultiInheritF1: 0.85,
    },
    'deobfuscation-cff-mba-emu': {
      cffRecoveryRate: 0.95,
      naturalFsmFalsePositiveRate: 0.0,
      mbaSimplificationRate: 0.95,
      mbaEquivProofErrors: 0,
      miniEmuDecodeRecall: 0.90,
      miniEmuOutOfBoundsWrites: 0,
    },
    'hexdb-memory-budgets': {
      hexdbXrefMissingRate: 0.0,
      hexdbQueryMedianMs: 20.0,
      mobilePeakHeapMb: 180,
      desktopPeakHeapMb: 512,
      ioTransferRatio: 0.08,
      wasmSizeRawMib: 0.8,
      wasmSizeGzipKib: 300,
    },
    'export-ui-interop-rollback-parity': {
      primaryNavLength: 4,
      missingUiFiles: 0,
      uiXssSinkCount: 0,
      exportInteropRoundTripRate: 1.0,
      wasmJsParityRate: 1.0,
      wasmExternalImports: 0,
    },
  };
  for (const [k, v] of Object.entries(overrides)) {
    base[k] = { ...base[k], ...v };
  }
  return base;
}

/* ── 1. ida-differential.py ──────────────────────────────────────────────── */

test('REG-IDA-GNU11: both differential drivers use the product dialect and reject incompatible declarations', () => {
  const result = spawnSync('python3', ['-I', '-B', '-c', `
import runpy, tempfile
from pathlib import Path
compile_c = runpy.run_path(${JSON.stringify(IDA_DIFF_PY)})['compile_c']
with tempfile.TemporaryDirectory() as d:
    for tag in ('ida', 'hex'):
        code = '#if __STDC_VERSION__ != 201112L || defined(__STRICT_ANSI__)\\n#error expected GNU11\\n#endif\\nint main(void){return 0;}'
        _, status, err = compile_c(code, Path(d), tag)
        assert status == 'ok', err
        bad = '#include <stdlib.h>\\nextern unsigned long malloc();\\nint main(void){return 0;}'
        _, status, err = compile_c(bad, Path(d), tag)
        assert status == 'compile_error', (status, err)
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('ida-differential.py penalizes missing_in_hex in denominator and fails --gate', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-diff-missing-'));
  try {
    const refPath = path.join(tmp, 'ref.c');
    fs.writeFileSync(
      refPath,
      [
        '/* Function: add_one @ 0x1000 */',
        'int add_one(int x) { return x + 1; }',
        '/* Function: add_two @ 0x2000 */',
        'int add_two(int x) { return x + 2; }',
      ].join('\n'),
      'utf8',
    );
    const caseId = 'case-missing-check';
    const manifestPath = path.join(tmp, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ cases: [{ id: caseId, reference: { path: 'ref.c' } }] }),
      'utf8',
    );
    const pbDir = path.join(tmp, 'pb');
    fs.mkdirSync(pbDir, { recursive: true });
    const hexFilename = `${Buffer.from(caseId, 'utf8').toString('hex')}.json`;

    // Only 1 of 2 IDA functions present in Hex output
    fs.writeFileSync(
      path.join(pbDir, hexFilename),
      JSON.stringify({
        functions: [
          { address: '0x1000', name: 'add_one', pseudocode: 'int add_one(int x) { return x + 1; }' },
        ],
      }),
      'utf8',
    );
    const outMissing = path.join(tmp, 'report-missing.json');
    const resMissing = spawnSync(
      'python3',
      ['-I', IDA_DIFF_PY, pbDir, outMissing, '--manifest', manifestPath, '--gate'],
      { encoding: 'utf8' },
    );
    assert.equal(resMissing.status, 1, `expected --gate failure when missing_in_hex > 0, stderr=${resMissing.stderr}`);
    const reportMissing = JSON.parse(fs.readFileSync(outMissing, 'utf8'));
    assert.equal(reportMissing.totalFunctions, 2);
    assert.equal(reportMissing.matchedFunctions, 1);
    assert.equal(reportMissing.counts.missing_in_hex, 1);
    assert.equal(reportMissing.counts.match, 1);
    assert.equal(reportMissing.coverage, 0.5);
    assert.equal(reportMissing.gate.passed, false);
    assert.ok(reportMissing.gate.reasons.some((r) => r.includes('missing_in_hex')));
    assert.deepEqual(reportMissing.cases[0].missingInHexAddresses, ['0x2000']);

    // Now supply both functions -> gate passes
    fs.writeFileSync(
      path.join(pbDir, hexFilename),
      JSON.stringify({
        functions: [
          { address: '0x1000', name: 'add_one', pseudocode: 'int add_one(int x) { return x + 1; }' },
          { address: '0x2000', name: 'add_two', pseudocode: 'int add_two(int x) { return x + 2; }' },
        ],
      }),
      'utf8',
    );
    const outFull = path.join(tmp, 'report-full.json');
    const resFull = spawnSync(
      'python3',
      ['-I', IDA_DIFF_PY, pbDir, outFull, '--manifest', manifestPath, '--gate'],
      { encoding: 'utf8' },
    );
    assert.equal(resFull.status, 0, `expected --gate pass on full coverage, stderr=${resFull.stderr}`);
    const reportFull = JSON.parse(fs.readFileSync(outFull, 'utf8'));
    assert.equal(reportFull.totalFunctions, 2);
    assert.equal(reportFull.counts.missing_in_hex, 0);
    assert.equal(reportFull.counts.match, 2);
    assert.equal(reportFull.coverage, 1.0);
    assert.equal(reportFull.gate.passed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ida-differential.py never marks upper-32-bit return divergence (0x100000001 vs 0x1) as match', () => {
  const pyCheck = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("ida_diff", ${JSON.stringify(IDA_DIFF_PY)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Case 1: IDA int32 returns 0x1, Hex int64 returns 0x100000001 -> MUST be mismatch (not verified junk)
st1, w32_1, _, _ = mod.compare_return_values(
    [0x1], [0x100000001], [(1,)], {"retWidth": "int32"}, {"retWidth": "int64"}
)
# Case 2: IDA int64 returns 0x100000001, Hex int32 returns 0x1 -> MUST be mismatch even if junk flag set
st2, w32_2, _, _ = mod.compare_return_values(
    [0x100000001], [0x1], [(1,)], {"retWidth": "int64"}, {"retWidth": "int32"}, upper_bits_verified_junk=True
)
# Case 3: IDA int32 returns (int32_t)-1 sign-extended (0xffffffffffffffff), Hex int64 returns zero-extended 0xffffffff
st3, w32_3, _, _ = mod.compare_return_values(
    [0xffffffffffffffff], [0x00000000ffffffff], [(-1,)], {"retWidth": "int32"}, {"retWidth": "int64"}
)
# Case 4: IDA int32 returns 0x1, Hex int64 returns 0x100000001 WITH upper_bits_verified_junk=True -> match
st4, w32_4, _, _ = mod.compare_return_values(
    [0x1], [0x100000001], [(1,)], {"retWidth": "int32"}, {"retWidth": "int64"}, upper_bits_verified_junk=True
)
print(json.dumps([[st1, w32_1], [st2, w32_2], [st3, w32_3], [st4, w32_4]]))
`;
  const proc = spawnSync('python3', ['-I', '-c', pyCheck], { encoding: 'utf8' });
  assert.equal(proc.status, 0, proc.stderr);
  const [c1, c2, c3, c4] = JSON.parse(proc.stdout.trim());
  assert.deepEqual(c1, ['mismatch', false]);
  assert.deepEqual(c2, ['mismatch', false]);
  assert.deepEqual(c3, ['match', true]);
  assert.deepEqual(c4, ['match', true]);

  // End-to-end compiled C verification through ida-differential.py CLI
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-diff-w32-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'ref.c'),
      '/* Function: ret_one @ 0x3000 */\nint ret_one(int x) { return (x & 1) ? 1 : 0; }\n',
      'utf8',
    );
    const caseId = 'case-upper32-divergence';
    const manifestPath = path.join(tmp, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ cases: [{ id: caseId, reference: { path: 'ref.c' } }] }),
      'utf8',
    );
    const pbDir = path.join(tmp, 'pb');
    fs.mkdirSync(pbDir, { recursive: true });
    const hexFilename = `${Buffer.from(caseId, 'utf8').toString('hex')}.json`;
    fs.writeFileSync(
      path.join(pbDir, hexFilename),
      JSON.stringify({
        functions: [
          {
            address: '0x3000',
            name: 'ret_one',
            pseudocode: 'uint64_t ret_one(int x) { return (x & 1) ? 0x100000001ULL : 0ULL; }',
          },
        ],
      }),
      'utf8',
    );
    const outPath = path.join(tmp, 'report.json');
    const cli = spawnSync(
      'python3',
      ['-I', IDA_DIFF_PY, pbDir, outPath, '--manifest', manifestPath, '--gate'],
      { encoding: 'utf8' },
    );
    assert.equal(cli.status, 1, 'upper-32-bit return divergence must fail --gate');
    const rep = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(rep.counts.mismatch, 1);
    assert.equal(rep.counts.match, 0);
    assert.equal(rep.mismatches[0].idaResult, '0x0000000000000001');
    assert.equal(rep.mismatches[0].hexResult, '0x0000000100000001');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ── 2. run-exebench.mjs ─────────────────────────────────────────────────── */

test('run-exebench jsonEqual enforces exact integer equality and >2^53 BigInt precision while keeping FP tolerance', () => {
  // Integers must match exactly (no 1e-5 relative tolerance)
  assert.equal(jsonEqual(1000000, 1000000), true);
  assert.equal(jsonEqual(1000000, 1000001), false);
  assert.equal(jsonEqual(-1000000, -1000001), false);
  assert.equal(jsonEqual(10000000, 10000005), false);

  // Non-integer floats still allow 1e-5 relative tolerance
  assert.equal(jsonEqual(1.5, 1.500001), true);
  assert.equal(jsonEqual(1.5, 1.501), false);
  assert.equal(jsonEqual(100, 100.0005), true);
  assert.equal(jsonEqual(Number.NaN, Number.NaN), true);

  // > 2^53 integers preserve exact precision via BigInt
  const a = parseJsonPreservingLargeInts('{"v": 9007199254740992}');
  const b = parseJsonPreservingLargeInts('{"v": 9007199254740993}');
  const c = parseJsonPreservingLargeInts('{"v": 9007199254740993}');
  assert.equal(typeof a.v, 'bigint');
  assert.equal(typeof b.v, 'bigint');
  assert.equal(jsonEqual(a, b), false);
  assert.equal(jsonEqual(b, c), true);

  const u64a = normalizeExpectedJson({ var: ['ret'], value: ['18446744073709551615'] });
  const u64b = normalizeExpectedJson({ var: ['ret'], value: ['18446744073709551614'] });
  assert.equal(jsonEqual(u64a, u64b), false);
  assert.equal(stringifyJsonWithBigInt(u64a), '{"ret":18446744073709551615}');
});

test('run-exebench validateIoPairs fails explicitly on input/output length mismatch instead of truncating', () => {
  assert.throws(
    () => validateIoPairs({ input: [{ var: ['a'], value: ['1'] }, { var: ['a'], value: ['2'] }], output: [{ var: ['r'], value: ['1'] }] }),
    /length mismatch/i,
  );
  assert.throws(
    () => validateIoPairs({ input: [{ var: ['a'], value: ['1'] }], output: [{ var: ['r'], value: ['1'] }, { var: ['r'], value: ['2'] }] }),
    /length mismatch/i,
  );
  const ok = validateIoPairs({ input: [{ var: ['a'], value: ['1'] }], output: [{ var: ['r'], value: ['1'] }] });
  assert.equal(ok.count, 1);
});

test('run-exebench --merge validates receipt id, opt, and provenance.git SHA consistency', () => {
  const gitA = { sha: 'a'.repeat(40), headSha: 'a'.repeat(40), dirty: false, dirtyEntries: [] };
  const gitB = { sha: 'b'.repeat(40), headSha: 'b'.repeat(40), dirty: false, dirtyEntries: [] };
  const tasks = [{ id: 't1' }, { id: 't2' }];

  const validReceipts = [
    { id: 't1-O2', opt: 'O2', provenance: { git: gitA }, original: 'PASS', engine: 'wasm', raw: 'PASS', clean: 'PASS' },
    { id: 't2-O2', opt: 'O2', provenance: { git: gitA }, original: 'PASS', engine: 'wasm', raw: 'PASS', clean: 'PASS' },
  ];
  const merged = validateMergedReceipts(validReceipts, { tasks, opt: 'O2', expectedGit: gitA });
  assert.equal(merged.git.sha, gitA.sha);

  // Missing provenance.git SHA -> fail
  assert.throws(
    () => validateMergedReceipts([validReceipts[0], { ...validReceipts[1], provenance: {} }], { tasks, opt: 'O2', expectedGit: gitA }),
    /missing provenance\.git/i,
  );

  // Mixed git SHAs across receipts -> fail
  assert.throws(
    () => validateMergedReceipts([validReceipts[0], { ...validReceipts[1], provenance: { git: gitB } }], { tasks, opt: 'O2', expectedGit: gitA }),
    /provenance\.git mismatch/i,
  );

  // Stale receipts vs current checkout SHA -> fail
  assert.throws(
    () => validateMergedReceipts(validReceipts, { tasks, opt: 'O2', expectedGit: gitB }),
    /stale provenance\.git/i,
  );

  // Wrong receipt id -> fail
  assert.throws(
    () => validateMergedReceipts([{ ...validReceipts[0], id: 'wrong-O2' }, validReceipts[1]], { tasks, opt: 'O2', expectedGit: gitA }),
    /id mismatch/i,
  );

  // Wrong opt -> fail
  assert.throws(
    () => validateMergedReceipts([{ ...validReceipts[0], opt: 'O0' }, validReceipts[1]], { tasks, opt: 'O2', expectedGit: gitA }),
    /opt mismatch/i,
  );

  // CLI --merge test: stale receipt SHA must fail with non-zero exit code; matching checkout SHA passes
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-exebench-merge-'));
  try {
    const corpusPath = path.join(tmp, 'corpus.json');
    fs.writeFileSync(corpusPath, JSON.stringify({ suite: 'test-suite', tasks: [{ id: 'task0' }] }), 'utf8');
    const corpusSha256 = createHash('sha256').update(fs.readFileSync(corpusPath)).digest('hex');
    const outDir = path.join(tmp, 'out');
    const casesDir = path.join(outDir, 'cases');
    fs.mkdirSync(casesDir, { recursive: true });

    // Stale receipt
    fs.writeFileSync(
      path.join(casesDir, 'task0-O2.json'),
      JSON.stringify({
        id: 'task0-O2',
        opt: 'O2',
        provenance: { git: { sha: '0'.repeat(40), headSha: '0'.repeat(40), dirty: false, dirtyEntries: [] }, corpusSha256 },
        original: 'PASS',
        engine: 'wasm',
        raw: 'PASS',
        clean: 'PASS',
      }),
      'utf8',
    );
    const staleRun = spawnSync(
      process.execPath,
      [RUN_EXEBENCH_MJS, '--out', outDir, '--corpus', corpusPath, '--opt', 'O2', '--merge'],
      { encoding: 'utf8' },
    );
    assert.notEqual(staleRun.status, 0, 'stale receipt SHA must fail --merge');
    assert.match(staleRun.stderr, /provenance\.git/i);

    // Matching current checkout git identity -> passes
    const currentGit = gitIdentity();
    fs.writeFileSync(
      path.join(casesDir, 'task0-O2.json'),
      JSON.stringify({
        id: 'task0-O2',
        opt: 'O2',
        provenance: { git: currentGit, corpusSha256 },
        original: 'PASS',
        engine: 'wasm',
        raw: 'PASS',
        clean: 'PASS',
      }),
      'utf8',
    );
    const okRun = spawnSync(
      process.execPath,
      [RUN_EXEBENCH_MJS, '--out', outDir, '--corpus', corpusPath, '--opt', 'O2', '--merge'],
      { encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    const summary = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
    assert.equal(summary.cleanWasmPass, 1);
    assert.equal(summary.provenance.git.headSha, currentGit.headSha);
    assert.equal(summary.provenance.corpusSha256, corpusSha256);

    // Same task IDs and revision, different corpus bytes: the old receipt is stale.
    fs.appendFileSync(corpusPath, '\n');
    const changed = spawnSync(
      process.execPath,
      [RUN_EXEBENCH_MJS, '--out', outDir, '--corpus', corpusPath, '--opt', 'O2', '--merge'],
      { encoding: 'utf8' },
    );
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /corpusSha256 mismatch/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/* ── 3. gate-e-scorecard.mjs & gate-e-corpora.mjs ────────────────────────── */

test('gate-e-corpora and gate-e-scorecard align canonical IDA baseline names and never fake-pass null baselines', () => {
  const axis3 = measureAxis3StructBitfield();
  assert.equal(axis3.metrics.idaMacroF1, null);
  assert.equal(axis3.metrics.idaBitfieldF1, null);
  assert.equal(axis3.metrics.idaStructF1, null);

  const axis6 = measureAxis6HexSigDelta();
  assert.equal(axis6.metrics.idaSameOptF1, null);
  assert.equal(axis6.metrics.idaCrossOptF1, null);

  // Canonical names work and pass when measured
  const fullPass = evaluateGateEScorecard(makeFullPassingMetrics());
  assert.equal(fullPass.verdict, 'BEYOND_IDA_TOTAL_PASS');
  assert.equal(fullPass.passed, true);
  assert.equal(fullPass.exitCode, 0);

  // Canonical idaSameOptF1 is actually respected (not ignored/defaulted to 0.90)
  const highIdaSame = evaluateGateEScorecard(makeFullPassingMetrics({
    'hexsig-delta-porting': { idaSameOptF1: 0.99, sameOptF1: 0.94 },
  }));
  assert.equal(highIdaSame.verdict, 'FAIL');
  assert.equal(highIdaSame.axes.find((a) => a.id === 'hexsig-delta-porting').status, 'FAIL');

  // Legacy alias idaFlirtSameOptF1 / idaFlirtCrossOptF1 remains accepted when canonical keys absent
  const legacyAlias = makeFullPassingMetrics();
  delete legacyAlias['hexsig-delta-porting'].idaSameOptF1;
  delete legacyAlias['hexsig-delta-porting'].idaCrossOptF1;
  legacyAlias['hexsig-delta-porting'].idaFlirtSameOptF1 = 0.92;
  legacyAlias['hexsig-delta-porting'].idaFlirtCrossOptF1 = 0.52;
  assert.equal(evaluateGateEScorecard(legacyAlias).verdict, 'BEYOND_IDA_TOTAL_PASS');

  // Null or undefined IDA baselines MUST mark axis UNMEASURED and NEVER emit BEYOND_IDA_TOTAL_PASS
  for (const [axisId, field] of [
    ['struct-bitfield-union', 'idaMacroF1'],
    ['struct-bitfield-union', 'idaBitfieldF1'],
    ['struct-bitfield-union', 'idaStructF1'],
    ['hexsig-delta-porting', 'idaSameOptF1'],
    ['hexsig-delta-porting', 'idaCrossOptF1'],
  ]) {
    for (const missingVal of [null, undefined]) {
      const m = makeFullPassingMetrics({ [axisId]: { [field]: missingVal } });
      const res = evaluateGateEScorecard(m);
      assert.notEqual(res.verdict, 'BEYOND_IDA_TOTAL_PASS', `${axisId}.${field}=${missingVal} must not emit BEYOND_IDA_TOTAL_PASS`);
      assert.equal(res.verdict, 'UNMEASURED', `${axisId}.${field}=${missingVal} should yield UNMEASURED`);
      assert.equal(res.passed, false);
      assert.equal(res.exitCode, 1);
      const ax = res.axes.find((a) => a.id === axisId);
      assert.equal(ax.status, 'UNMEASURED');
      assert.equal(ax.passed, false);
    }
  }
});

/* ── 4. run-ida.mjs ──────────────────────────────────────────────────────── */

test('run-ida.mjs explicitly emits archMatch: false and validForArm64Supremacy: false in output schema', () => {
  const summary = buildIdaReferenceSummary({
    corpus: { suite: 'humaneval-decompile-c-aarch64', arch: 'aarch64' },
    engine: 'ida',
    opts: ['O0'],
    receipts: [{ id: 't0-O0', opt: 'O0', original: 'PASS', state: 'PASS', compatLimited: false, log: null }],
    provenance: { git: null },
  });
  assert.equal(summary.schema, IDA_SUMMARY_SCHEMA);
  assert.equal(summary.artifactArch, 'x86_64');
  assert.equal(summary.targetArch, 'aarch64');
  assert.equal(summary.archMatch, false);
  assert.equal(summary.validForArm64Supremacy, false);

  // End-to-end CLI check on a minimal 1-task synthetic corpus
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-run-ida-'));
  try {
    const corpusPath = path.join(tmp, 'corpus.json');
    fs.writeFileSync(
      corpusPath,
      JSON.stringify({
        suite: 'synthetic-aarch64',
        arch: 'aarch64',
        source: 'unit-test',
        opts: ['O0'],
        tasks: [
          {
            id: 's0',
            funcDep: '#include <assert.h>',
            func: 'int func0(int x) { return x + 1; }',
            test: 'int main(void) { assert(func0(2) == 3); return 0; }',
            idaX86_64Pseudo: { O0: 'int func0(int x) { return x + 1; }' },
          },
        ],
      }),
      'utf8',
    );
    const outDir = path.join(tmp, 'out');
    const cli = spawnSync(
      process.execPath,
      [RUN_IDA_MJS, '--out', outDir, '--corpus', corpusPath, '--jobs', '1'],
      { encoding: 'utf8' },
    );
    assert.equal(cli.status, 0, cli.stderr);
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
    assert.equal(written.archMatch, false);
    assert.equal(written.validForArm64Supremacy, false);
    assert.equal(written.artifactArch, 'x86_64');
    assert.equal(written.targetArch, 'aarch64');
    assert.equal(written.total.denominator, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
