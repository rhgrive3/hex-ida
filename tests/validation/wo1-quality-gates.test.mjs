import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateGoldenRebaseline } from '../../tools/validation/golden-rebaseline-gate.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { analyzeDecompiledC, measureGoldenManifest } from '../../tools/decompiler/quality/measure.mjs';
import { extractCallerStackStoreOffsets, verifyDarwinOracle } from '../../tools/abi/gen-darwin-oracle.mjs';

test('G-GOLDEN: rejects golden manifest edits without CHANGE.json or with quality regression', () => {
  assert.equal(validateGoldenRebaseline({ changedFiles: ['cpp/src/foo.cpp'] }).ok, true);

  const missingChange = validateGoldenRebaseline({
    manifestData: { functions: [{ output_bytes: 10000 }] },
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json'],
    changeData: null,
  });
  assert.equal(missingChange.ok, false);

  const byteDrop = validateGoldenRebaseline({
    manifestData: { functions: [{ output_bytes: 8000 }] },
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 8000, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(byteDrop.ok, false);

  const clangDrop = validateGoldenRebaseline({
    manifestData: { functions: [{ output_bytes: 10100 }] },
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 10100, clangPass: 40, undeclaredNames: 0 },
    },
  });
  assert.equal(clangDrop.ok, false);

  const valid = validateGoldenRebaseline({
    manifestData: { functions: [{ output_bytes: 10500 }] },
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 40, undeclaredNames: 5 },
      after: { totalBytes: 10500, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(valid.ok, true);
});

test('Decompiler policy: no JS line-count ceilings in local checks or PR CI', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const workflow = readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  assert.equal(Object.hasOwn(pkg.scripts, 'decompiler-freeze:test'), false);
  assert.doesNotMatch(Object.values(pkg.scripts).join('\n'), /(?:js-)?decompiler-freeze/);
  assert.doesNotMatch(workflow, /(?:js-)?decompiler-freeze/);
  for (const file of ['decompiler-freeze.mjs', 'js-decompiler-freeze.mjs',
    'decompiler-freeze-baseline.json', 'js-decompiler-lines-baseline.json']) {
    assert.equal(existsSync(new URL('../../tools/validation/' + file, import.meta.url)), false, file);
  }
});

test('Stage Q measure.mjs C-lexer detects undeclared identifiers, empty blocks, and clang syntax', () => {
  const broken = analyzeDecompiledC('int f(int a1) { while (a1 > 0) {} return ghost_var; }', { runClang: true });
  assert.equal(broken.emptyBlocks, 1);
  assert.deepEqual(broken.undeclaredNames, ['ghost_var']);
  assert.equal(broken.clangSyntaxOk, false);

  const clean = analyzeDecompiledC('int f(int a1) { int v1 = a1 + 1; return v1; }', { runClang: true });
  assert.equal(clean.emptyBlocks, 0);
  assert.equal(clean.undeclaredCount, 0);
  assert.equal(clean.clangSyntaxOk, true);

  const golden = measureGoldenManifest({ runClang: false });
  assert.equal(golden.count, 45);
});

test('G-GOLDEN: enforces finite numbers, exact 15% boundary, and actual manifest.json bytes (#9930)', () => {
  const nanMetric = validateGoldenRebaseline({
    manifestData: { functions: [{ output_bytes: 10000 }] },
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 'not-a-number', undeclaredNames: 0 },
      after: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(nanMetric.ok, false);

  const exact15Drop = validateGoldenRebaseline({
    manifestData: { functions: [{ output_bytes: 8500 }] },
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 8500, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(exact15Drop.ok, false);

  const manifestMismatch = validateGoldenRebaseline({
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
    },
    manifestData: { functions: [{ output_bytes: 9999 }] },
  });
  assert.equal(manifestMismatch.ok, false);

  const manifestMatch = validateGoldenRebaseline({
    baseManifestData: { functions: [{ output_bytes: 10000 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 9500, clangPass: 45, undeclaredNames: 0 },
    },
    manifestData: { functions: [{ output_bytes: 4000 }, { output_bytes: 5500 }] },
  });
  assert.equal(manifestMatch.ok, true);
});

// Strip YAML comments so a commented-out step or trigger does not count as wired (#10068 review).
function yamlCodeLines(text) {
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*#/.test(line)) return '';
    const hash = line.search(/\s#/);
    return hash >= 0 ? line.slice(0, hash) : line;
  });
}

// Body lines of a top-level job (two-space key) until the next top-level job.
function jobBody(lines, job) {
  const start = lines.findIndex((line) => line.trimEnd() === `  ${job}:`);
  assert.notEqual(start, -1, `job ${job} missing`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line) || /^\S/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

// Top-level `on:` triggers (two-space keys directly under `on:`).
function workflowTriggers(lines) {
  const start = lines.findIndex((line) => /^on:\s*$/.test(line));
  assert.notEqual(start, -1, 'workflow has no block-style on: section');
  const triggers = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const m = /^ {2}([A-Za-z_]+):/.exec(line);
    if (m) triggers.push(m[1]);
  }
  return triggers;
}

// Extract commands only from step run bodies, including inline run and
// shell line continuations. This intentionally checks the repository's block
// YAML workflow shape; unsupported layouts must fail closed rather than match prose.
function runStepCommands(body) {
  const lines = body.split('\n');
  const steps = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^( {6}- | {8})run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    if (!/^\|[-+]?$/.test(m[2])) {
      if (m[2]) steps.push([m[2].trim()]);
      continue;
    }
    const block = [];
    while (i + 1 < lines.length && (!lines[i + 1].trim() || /^ {10}\S/.test(lines[i + 1]) || /^ {11,}\S/.test(lines[i + 1]))) {
      block.push(lines[++i]);
    }
    steps.push(block.join('\n').replace(/[ \t]*\\\r?\n[ \t]*/g, ' ').split('\n').map(line => line.trim()).filter(Boolean));
  }
  return steps;
}

function stepCommands(body) {
  return runStepCommands(body).flat();
}

function assertQualityWiring(fastText, qualityText) {
  const fast = stepCommands(jobBody(yamlCodeLines(fastText), 'fast'));
  for (const tool of ['golden-rebaseline-gate', 'assert-strength', 'test-registry-check', 'runtime-size-gate']) {
    assert.ok(fast.some(line => new RegExp('^node tools/validation/' + tool + '\\.mjs\\b').test(line)), tool + ' not run by the fast job');
  }
  const qualityLines = yamlCodeLines(qualityText);
  assert.ok(workflowTriggers(qualityLines).includes('pull_request'), 'G-RECOMPILE must run on pull_request');
  const steps = runStepCommands(jobBody(qualityLines, 'g-recompile'));
  const commands = steps.flat();
  const measure = commands.filter(line => /^(?:"\$\{toolchain\[@\]\}" )?node tools\/decompiler\/quality\/measure\.mjs --corpus tools\/decompiler\/corpus\/corpus-v1\.json(?:\s|$)/.test(line));
  const validate = commands.filter(line => /^node tools\/decompiler\/quality\/validate-report\.mjs\s/.test(line));
  const baseMeasure = measure.find(line => /--out "\$BASE_REPORT" --sha "\$BASE_SHA"/.test(line));
  assert.ok(baseMeasure, 'exact-base measurement missing');
  assert.match(baseMeasure, /(?:^|\s)--native-bin "\$BASE_BIN"(?:\s|$)/, 'exact-base native binary missing');
  const candidateMeasure = measure.find(line => /--out "\$HEAD_REPORT" --sha "\$TARGET_SHA"/.test(line));
  assert.ok(candidateMeasure, 'candidate measurement missing');
  assert.match(candidateMeasure, /(?:^|\s)"\$\{COMPARE_ARGS\[@\]\}"(?:\s|$)/, 'candidate comparison missing');
  // A shell array is local to one run step. Require exactly the checked
  // branch immediately before measurement (allow only the error-mode change).
  // This rejects separate steps and any intervening reassignment or command.
  const candidateStep = steps.find(step => step.includes(candidateMeasure));
  const beforeMeasure = candidateStep.slice(0, candidateStep.indexOf(candidateMeasure));
  const compareStart = beforeMeasure.lastIndexOf('COMPARE_ARGS=()');
  assert.notEqual(compareStart, -1, 'same-step comparison setup missing');
  const compareSetup = beforeMeasure.slice(compareStart);
  assert.match(compareSetup.join('\n'), /^COMPARE_ARGS=\(\)\nif \[ "\$\{\{ steps\.baseline\.outputs\.has_baseline \}\}" = "true" \]; then\nCOMPARE_ARGS=\(--compare reports\/wo1-quality\/baseline\/decompiler-quality-report\.json\)\nelif \[ "\$EVENT_NAME" = "pull_request" \]; then\n(?:echo [^\n]*\n)?exit 1\nfi(?:\nset \+e)?$/, 'baseline comparison or PR missing-baseline fail-closed exit missing');
  assert.ok(validate.some(line => /^node tools\/decompiler\/quality\/validate-report\.mjs "\$BASE_REPORT" "\$BASE_SHA"(?:\s|$)/.test(line)), 'exact-base report validation missing');
  assert.ok(validate.some(line => /^node tools\/decompiler\/quality\/validate-report\.mjs "\$HEAD_REPORT" "\$TARGET_SHA"(?:\s|$)/.test(line)), 'candidate report validation missing');
}

test('Decompiler policy: retain substantive quality and integrity gates', () => {
  const fast = readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const quality = readFileSync(new URL('../../.github/workflows/decompiler-quality.yml', import.meta.url), 'utf8');
  assertQualityWiring(fast, quality);
});

test('Decompiler policy: wiring check rejects commented-out steps and removed triggers', () => {
  const lines = yamlCodeLines(['on:', '  push:', '  # pull_request:', 'jobs:', '  fast:', '    steps:',
    '      - run: |', '          # node tools/validation/assert-strength.mjs', '  other:', '    steps: []'].join('\n'));
  assert.deepEqual(workflowTriggers(lines), ['push']);
  assert.doesNotMatch(jobBody(lines, 'fast'), /assert-strength/);
});

test('Decompiler policy: exact base and candidate evidence are independently required (#10068)', () => {
  const fast = ['jobs:', '  fast: ', '    steps:',
    ...['golden-rebaseline-gate', 'assert-strength', 'test-registry-check', 'runtime-size-gate'].map(tool =>
      '      - run: node tools/validation/' + tool + '.mjs')].join('\n');
  const baseMeasure = '          node tools/decompiler/quality/measure.mjs --corpus tools/decompiler/corpus/corpus-v1.json --native-bin "$BASE_BIN" --out "$BASE_REPORT" --sha "$BASE_SHA"';
  const headMeasure = '          node tools/decompiler/quality/measure.mjs ' + '\\' + '\n            --corpus tools/decompiler/corpus/corpus-v1.json ' + '\\' + '\n            --out "$HEAD_REPORT" --sha "$TARGET_SHA" "${COMPARE_ARGS[@]}"';
  const baseValidate = '          node tools/decompiler/quality/validate-report.mjs "$BASE_REPORT" "$BASE_SHA"';
  const headValidate = '          node tools/decompiler/quality/validate-report.mjs "$HEAD_REPORT" "$TARGET_SHA"';
  const quality = ['on:', '  pull_request:', 'jobs:', '  g-recompile:', '    steps:', '      - run: |',
    baseMeasure, baseValidate, '      - run: |',
    '          COMPARE_ARGS=()',
    '          if [ "${{ steps.baseline.outputs.has_baseline }}" = "true" ]; then',
    '            COMPARE_ARGS=(--compare reports/wo1-quality/baseline/decompiler-quality-report.json)',
    '          elif [ "$EVENT_NAME" = "pull_request" ]; then',
    '            exit 1',
    '          fi',
    '          set +e',
    headMeasure, headValidate].join('\n');
  assert.doesNotThrow(() => assertQualityWiring(fast, quality));
  for (const command of [baseMeasure, headMeasure, baseValidate, headValidate]) {
    assert.throws(() => assertQualityWiring(fast, quality.replace(command, '')), /missing/);
  }
  assert.throws(() => assertQualityWiring(fast, quality.replace(' --native-bin "$BASE_BIN"', '')), /exact-base native binary missing/);
  assert.throws(() => assertQualityWiring(fast, quality.replace(' "${COMPARE_ARGS[@]}"', '')), /candidate comparison missing/);
  assert.throws(() => assertQualityWiring(fast, quality.replace('COMPARE_ARGS=(--compare reports/wo1-quality/baseline/decompiler-quality-report.json)', 'COMPARE_ARGS=()')), /baseline comparison.*missing/);
  assert.throws(() => assertQualityWiring(fast, quality.replace('            exit 1', '            :')), /fail-closed exit missing/);
  assert.throws(() => assertQualityWiring(fast, quality.replace(headMeasure, '      - run: |\n' + headMeasure)), /same-step comparison setup missing/);
  assert.throws(() => assertQualityWiring(fast, quality.replace(headMeasure, '          COMPARE_ARGS=()\n' + headMeasure)), /baseline comparison.*missing/);
  assert.throws(() => assertQualityWiring(fast, quality.replace(headMeasure, '          unset COMPARE_ARGS\n' + headMeasure)), /baseline comparison.*missing/);
  assert.throws(() => assertQualityWiring(fast.replace('      - run: node tools/validation/assert-strength.mjs', '      # - run: node tools/validation/assert-strength.mjs'), quality), /assert-strength/);
  assert.throws(() => assertQualityWiring(fast, quality.replace('  pull_request:', '  # pull_request:')), /pull_request/);
});

test('Stage Q measure.mjs: handles multi-declarators, struct types, castCount, and missing .c fail-closed (#9930)', () => {
  const sample = analyzeDecompiledC(`
    int f(int a1) {
      int a = 1, b = a1 + 2, *c = NULL;
      struct Foo s;
      while (true) {
        if (sizeof(int) > 0) {
          c = (int *)a1;
          break;
        }
      }
      return a + b + (int)s.x + *c;
    }
  `, { runClang: false });
  assert.equal(sample.undeclaredCount, 0, `unexpected undeclared: ${sample.undeclaredNames.join(', ')}`);
  assert.equal(sample.castCount, 2);

  const missingGolden = measureGoldenManifest({ runClang: true });
  assert.equal(missingGolden.ok, false);
  assert.equal(missingGolden.missingSourceCount, 45);
  assert.equal(missingGolden.clangPass, 0);
});

test('Darwin ABI oracle: parses stp/stur within caller bounds and fails closed when clang unavailable (#9937)', () => {
  const fakeAsm = `
_other:
  str x0, [sp, #99]
_caller:
  stp x29, x30, [sp, #-16]!
  stur x0, [sp]
  stp x1, x2, [sp, #8]
  bl _callee
  str x3, [sp, #40]
  ret
  .cfi_endproc
`;
  assert.deepEqual(extractCallerStackStoreOffsets(fakeAsm), [0, 8, 16]);

  const noClangFail = verifyDarwinOracle({ compileFn: () => ({ available: false, error: 'clang missing' }) });
  assert.equal(noClangFail.ok, false);
  assert.equal(noClangFail.clangAvailable, false);

  const noClangAllowed = verifyDarwinOracle({
    allowNoClang: true,
    compileFn: () => ({ available: false, error: 'clang missing' }),
  });
  assert.equal(noClangAllowed.ok, true);
});

test('Stage Q measures the function after helper and guarded typedef preambles', () => {
  const code = `
#include <stdint.h>
#ifndef HEX_A64_Q_COPY
#define HEX_A64_Q_COPY
static void generated_helper(void) { }
#endif
#ifndef HEX_USER_STRUCT
#define HEX_USER_STRUCT
typedef struct { uint64_t x; } hex_s_example;
#endif
uint64_t f(hex_s_example *a1) {
  hex_s_example *v1 = a1;
  return v1->x + ghost_var;
}
`;
  const broken = analyzeDecompiledC(code);
  assert.deepEqual(broken.undeclaredNames, ['ghost_var']);
  assert.equal(broken.emptyBlocks, 0);
  assert.equal(analyzeDecompiledC(code.replace(' + ghost_var', '')).undeclaredCount, 0);
});

test('REG-GOLDEN-MISSING a deleted or null manifest cannot substantiate CHANGE.json', () => {
  const metrics = { totalBytes: 100, clangPass: 1, undeclaredNames: 0 };
  const change = {
    baseManifestData: { functions: [{ output_bytes: 100 }] },
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: { before: metrics, after: metrics },
  };
  assert.equal(validateGoldenRebaseline({ ...change, manifestData: { functions: [{ output_bytes: 100 }] } }).ok, true);
  const missing = validateGoldenRebaseline({ ...change, manifestData: null });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join('\n'), /manifest\.json/);
});

test('REG-FACTS-PR the fast job checks live facts even for ordinary source PRs', t => {
  const workflow = readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const command = 'node tools/docs/gen-facts.mjs --check';
  const steps = jobBody(yamlCodeLines(workflow), 'fast').split(/(?=^      - )/m)
    .filter(step => runStepCommands(step).some(lines => lines.includes(command)));
  assert.equal(steps.length, 1);
  assert.doesNotMatch(steps[0], /^        if:/m);
  const [lines] = runStepCommands(steps[0]);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-facts-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ['tools/docs', 'wasm']) fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  for (const dir of ['tools/validation', 'tests', 'cpp']) fs.symlinkSync(path.resolve(dir), path.join(cwd, dir), 'dir');
  const generator = 'tools/docs/gen-facts.mjs';
  fs.copyFileSync(generator, path.join(cwd, generator));
  fs.writeFileSync(path.join(cwd, 'wasm/hex_engine.wasm'), Buffer.from('0061736d01000000', 'hex'));
  const generated = spawnSync(process.execPath, [generator], { cwd, encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);

  // REG-FACTS-PR: preserve the actual shell control flow while isolating
  // unrelated gates (including this test itself). A train-only if must fail.
  const runStep = (labels, script = lines.join('\n')) => spawnSync('bash', ['-eo', 'pipefail', '-c',
    'node() { if [[ "$1" == "tools/docs/gen-facts.mjs" ]]; then command node "$@"; fi; }\n' + script,
  ], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, EVENT_NAME: 'pull_request', PR_LABELS: labels } });
  for (const labels of ['', 'generated-train']) {
    const clean = runStep(labels);
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /\[gen-facts\] PASS/);
  }
  const facts = path.join(cwd, 'docs/generated/facts.json');
  for (const corrupt of [() => fs.writeFileSync(facts, '{}'), () => fs.unlinkSync(facts)]) {
    corrupt();
    for (const labels of ['', 'generated-train']) {
      const result = runStep(labels);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /\[gen-facts\] FAIL.*facts\.json/);
    }
  }
  const mutant = lines.join('\n').replace(command, 'if [[ "$PR_LABELS" == generated-train ]]; then\n' + command + '\nfi');
  const bypassed = runStep('', mutant);
  assert.equal(bypassed.status, 0);
  assert.doesNotMatch(bypassed.stdout, /\[gen-facts\]/);
});
