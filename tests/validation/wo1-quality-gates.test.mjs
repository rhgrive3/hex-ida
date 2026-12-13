import assert from 'node:assert/strict';
import test from 'node:test';
import { validateGoldenRebaseline } from '../../tools/validation/golden-rebaseline-gate.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { analyzeDecompiledC, measureGoldenManifest } from '../../tools/decompiler/quality/measure.mjs';
import { extractCallerStackStoreOffsets, verifyDarwinOracle } from '../../tools/abi/gen-darwin-oracle.mjs';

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
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 'not-a-number', undeclaredNames: 0 },
      after: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(nanMetric.ok, false);

  const exact15Drop = validateGoldenRebaseline({
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 8500, clangPass: 45, undeclaredNames: 0 },
    },
  });
  assert.equal(exact15Drop.ok, false);

  const manifestMismatch = validateGoldenRebaseline({
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
    },
    manifestData: { functions: [{ output_bytes: 9999 }] },
  });
  assert.equal(manifestMismatch.ok, false);

  const manifestMatch = validateGoldenRebaseline({
    changedFiles: ['tests/fixtures/decomp-golden/manifest.json', 'tests/fixtures/decomp-golden/CHANGE.json'],
    changeData: {
      before: { totalBytes: 10000, clangPass: 45, undeclaredNames: 0 },
      after: { totalBytes: 9500, clangPass: 45, undeclaredNames: 0 },
    },
    manifestData: { functions: [{ output_bytes: 4000 }, { output_bytes: 5500 }] },
  });
  assert.equal(manifestMatch.ok, true);
});

test('Decompiler policy: retain substantive quality and integrity gates', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  const quality = new URL('../../.github/workflows/decompiler-quality.yml', import.meta.url);
  assert.match(workflow, /node tools\/validation\/golden-rebaseline-gate\.mjs/);
  assert.match(workflow, /node tools\/validation\/assert-strength\.mjs/);
  assert.match(workflow, /node tools\/validation\/test-registry-check\.mjs/);
  assert.match(workflow, /node tools\/validation\/runtime-size-gate\.mjs/);
  assert.equal(existsSync(quality), true);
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
