import assert from 'node:assert/strict';
import test from 'node:test';
import { validateGoldenRebaseline } from '../../tools/validation/golden-rebaseline-gate.mjs';
import { checkJsDecompilerFreeze } from '../../tools/validation/js-decompiler-freeze.mjs';
import { analyzeDecompiledC, measureGoldenManifest, stripHelperPreamble } from '../../tools/decompiler/quality/measure.mjs';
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

test('G-JSDECOMP: forbids raising baseline maxLines relative to base (#9930)', () => {
  const cur = checkJsDecompilerFreeze();
  const raised = checkJsDecompilerFreeze({ maxLinesOverride: cur.maxLines + 5, baseMaxLinesOverride: cur.maxLines });
  assert.equal(raised.ok, false);
  const kept = checkJsDecompilerFreeze({ maxLinesOverride: cur.maxLines, baseMaxLinesOverride: cur.maxLines });
  assert.equal(kept.ok, true);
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

test('WO1-Q: helper definitions before the function are not read as its body', () => {
  const helper = '#ifndef HEX_HELPER__hex_ror32\n#define HEX_HELPER__hex_ror32\n'
    + 'static inline uint32_t __hex_ror32(uint32_t x, uint64_t n)\n{\n    n &= 31;\n'
    + '    return n ? (x >> n) | (x << (32 - n)) : x;\n}\n#endif\n';
  const fn = 'uint32_t f(uint32_t a1)\n{\n    uint32_t v1;\n\n    v1 = __hex_ror32(a1, 3);\n    return v1;\n}\n';
  assert.equal(stripHelperPreamble(helper + fn), fn);
  const withHelper = analyzeDecompiledC(helper + fn, { runClang: true });
  const plain = analyzeDecompiledC(fn.replace('__hex_ror32(a1, 3)', 'a1 + 3'), { runClang: true });
  assert.equal(withHelper.undeclaredCount, 0);
  assert.equal(plain.undeclaredCount, 0);
  assert.equal(withHelper.clangSyntaxOk, true);
  // A real undeclared name in the function body is still counted.
  const broken = analyzeDecompiledC(helper + fn.replace('return v1;', 'return ghost_var;'));
  assert.deepEqual(broken.undeclaredNames, ['ghost_var']);
});


test('Stage Q preserves emitted aggregate typedef names without hiding undeclared values', () => {
  const preamble = "#ifndef HEX_STRUCT_FOO\n#define HEX_STRUCT_FOO\ntypedef struct hex_s_Foo { uint32_t value; } hex_s_Foo;\n#endif\n";
  const clean = analyzeDecompiledC(preamble + 'uint32_t f(hex_s_Foo *a1) { hex_s_Foo *v1 = (hex_s_Foo*)a1; return v1->value; }', { runClang: true });
  assert.deepEqual(clean.undeclaredNames, []);
  assert.equal(clean.castCount, 1);
  assert.equal(clean.clangSyntaxOk, true);
  const broken = analyzeDecompiledC(preamble + 'uint32_t f(hex_s_Foo *a1) { hex_s_Foo *v1 = a1; return v1->value + ghost; }');
  assert.deepEqual(broken.undeclaredNames, ['ghost']);
  assert.deepEqual(analyzeDecompiledC('int f(void) { return hex_s_Foo; }').undeclaredNames, ['hex_s_Foo']);
  const comment = '#ifndef HEX_HELPER_X\n#define HEX_HELPER_X\n/* typedef struct hex_s_Foo { int x; } hex_s_Foo; */\n#endif\n';
  assert.deepEqual(analyzeDecompiledC(comment + 'int f(void) { return hex_s_Foo; }').undeclaredNames, ['hex_s_Foo']);
});
