import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { scoreFunctionBoundaries, summarizeReceipts } from '../../tools/validation/analysis-bench/run-stripped-analysis-bench.mjs';
import { OBJC_CORPUS_CASES, buildStrippedObjcMacho } from '../../tools/validation/analysis-bench/objc-macho-corpus.mjs';
import { openProduct } from '../../tools/validation/public-benchmark/product-host.mjs';

test('scoreFunctionBoundaries computes exact Precision/Recall/F1 and funcEnds', () => {
  const gt = [
    { start: 0x1000n, end: 0x1040n },
    { start: 0x1040n, end: 0x1080n },
    { start: 0x1080n, end: 0x10c0n },
  ];
  const det = new BigUint64Array([0x1000n, 0x1040n, 0x2000n]);
  const ends = new BigUint64Array([0x1040n, 0n, 0n]);
  const res = scoreFunctionBoundaries(det, ends, gt);
  assert.equal(res.tp, 2);
  assert.equal(res.fp, 1);
  assert.equal(res.fn, 1);
  assert.equal(res.exactEndMatches, 1);
  assert.ok(Math.abs(res.precision - 2 / 3) < 1e-9);
  assert.ok(Math.abs(res.recall - 2 / 3) < 1e-9);
  assert.ok(Math.abs(res.f1 - 2 / 3) < 1e-9);
});

test('stripped Mach-O ObjC corpus is parsed end-to-end by openProduct + ensureObjc + ensureStrings + ensureProgram', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'hex-objc-test-'));
  try {
    const built = await buildStrippedObjcMacho(OBJC_CORPUS_CASES[2], tmp);
    const product = await openProduct(built.binPath);
    try {
      product.app.updateChrome = () => {};
      product.app.persistAnalysisSession = async () => {};
      await product.app.ensureObjc(product.sliceIndex);
      await product.app.ensureStrings();
      const prog = await product.app.ensureProgram();

      for (const m of built.gtMethods) {
        assert.equal(product.app.symbols.nameAt(m.imp), m.name, `expected ${m.name} at 0x${m.imp.toString(16)}`);
      }
      for (const c of built.gtClasses) {
        assert.ok(product.app.objcRuntime.classes.has(c.name), `missing class ${c.name}`);
      }
      for (const x of built.gtStringXrefs) {
        const refs = prog.refSitesTo(x.targetVa, 1n, 64);
        assert.ok(refs.some((r) => BigInt(r.site) === x.siteVa), `missing xref to 0x${x.targetVa.toString(16)}`);
      }
    } finally {
      await product.close();
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('summarizeReceipts aggregates all 3 axes cleanly', () => {
  const summary = summarizeReceipts([
    {
      id: 'c1',
      axis: 'elf',
      axis1: { gtCount: 10, detectedCount: 8, tp: 8, fp: 0, fn: 2, populatedEnds: 4, exactEndMatches: 2 },
      axis2: {
        libcPack: { tp: 4, fp: 1, fn: 4, discoveredGtCount: 8, totalGtCount: 10 },
        builtin: { tp: 0, fp: 0, fn: 8, discoveredGtCount: 8, totalGtCount: 10 },
      },
    },
    {
      id: 'o1',
      axis: 'objc',
      methods: { gt: 5, recovered: 5 },
      classes: { gt: 2, recovered: 2 },
      classRefs: { gt: 2, recovered: 2 },
      strings: { gt: 10, recovered: 10 },
      stringXrefs: { gt: 5, recovered: 5 },
    },
  ]);
  assert.equal(summary.axis1_stripped_static_glibc_boundaries.tp, 8);
  assert.equal(summary.axis2_stripped_libc_hexsig.libcArchivePack.tp, 4);
  assert.equal(summary.axis3_stripped_macho_objc_strings.methods.rate, 1);
});
