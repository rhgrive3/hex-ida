import assert from 'node:assert/strict';
import test from 'node:test';
import { validateGoldenRebaseline } from '../../tools/validation/golden-rebaseline-gate.mjs';
import { checkJsDecompilerFreeze } from '../../tools/validation/js-decompiler-freeze.mjs';
import { analyzeDecompiledC, measureGoldenManifest } from '../../tools/decompiler/quality/measure.mjs';

test('G-GOLDEN: rejects golden manifest edits without CHANGE.json or with quality regression', () => {
  assert.equal(validateGoldenRebaseline({ changedFiles: ['cpp/src/foo.cpp'] }).ok, true);

  const missingChange = validateGoldenRebaseline({
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json'],
    changeData: null,
  });
  assert.equal(missingChange.ok, false);

  const byteDrop = validateGoldenRebaseline({
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 8000, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(byteDrop.ok, false);

  const clangDrop = validateGoldenRebaseline({
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 10100, clangPass: 40, undeclaredNames: 0 },
    },
  });
  assert.equal(clangDrop.ok, false);

  const valid = validateGoldenRebaseline({
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 40, undeclaredNames: 5 },
      after: { totalBytes: 10500, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(valid.ok, true);
});

test('G-JSDECOMP: passes on current repo and fails when line count exceeds ceiling', () => {
  const ok = checkJsDecompilerFreeze();
  assert.equal(ok.ok, true, ok.reason);
  const over = checkJsDecompilerFreeze({ maxLinesOverride: ok.currentLines - 10 });
  assert.equal(over.ok, false);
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
