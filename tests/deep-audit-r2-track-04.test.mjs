import test from 'node:test';
import assert from 'node:assert/strict';

import '../js/words.js';
import { semanticAbiAdapter } from '../js/analysis/semantic-function-base.js';
import { libraryIndexFor } from '../js/analysis/library-code.js';
import { createAutoAnalysisQueue } from '../js/analysis/deobf/auto-analysis-queue.js';
import { gdtJsonToSdkIrUnit } from '../js/analysis/types/core/sdk-batch-compiler.js';

const { KIND, classifyWord, isPrefetchLiteral } = globalThis.Words;

// R2-T4-1: js/words.js:610 — PRFM (literal) must be classified as KIND.OTHER, not KIND.LITERAL
test('R2-T4-1: classifyWord() returns KIND.OTHER for ARM64 PRFM (literal) while keeping LDR (literal) as KIND.LITERAL', () => {
  // PRFM PLDL1KEEP, #0  -> opc=11, V=0, bits[29:24]=011000 -> 0xd8000000
  const prfmLit = 0xd8000000 >>> 0;
  assert.equal(isPrefetchLiteral(prfmLit), true);
  assert.equal(classifyWord(prfmLit), KIND.OTHER);

  // LDR X0, #0 -> opc=01, V=0 -> 0x58000000
  const ldrLit64 = 0x58000000 >>> 0;
  assert.equal(isPrefetchLiteral(ldrLit64), false);
  assert.equal(classifyWord(ldrLit64), KIND.LITERAL);
});

// R2-T4-2: js/analysis/semantic-function-base.js:810 — hiddenResultPointer: null must not throw TypeError
test('R2-T4-2: semanticAbiAdapter.returnLocations handles indirect return with hiddenResultPointer: null safely', () => {
  const abiPlugin = {
    id: 'test-abi-r2-t4-2',
    architecture: 'arm64',
    classifyReturn: () => ({
      abiId: 'test-abi-r2-t4-2',
      indirect: true,
      hiddenResultPointer: null,
      resultLocation: 'memory',
      completeness: 'exact',
      canonical: true,
      evidence: { source: 'test' },
    }),
  };
  const adapter = semanticAbiAdapter(abiPlugin, { architecture: 'arm64' });
  let res;
  assert.doesNotThrow(() => {
    res = adapter.returnLocations?.({ type: 'struct Big' }) ?? adapter.returnRegister?.({ type: 'struct Big' });
  });
  assert.ok(res == null || (Array.isArray(res) && res.length === 0));
});

// R2-T4-3: js/analysis/library-code.js:134-167 — pre-aborted signal throws AbortError and mid-yield fields/cxxRtti change recomputes
test('R2-T4-3: libraryIndexFor rejects pre-aborted signal even for small func lists and detects mid-yield fields change', async () => {
  const ac = new AbortController();
  ac.abort();
  const smallApp = {
    symbols: {
      gen: 1,
      funcs: [0x1000n, 0x1040n],
      nameAt: () => 'std::string::size()',
    },
    fields: null,
  };
  await assert.rejects(
    () => libraryIndexFor(smallApp, { signal: ac.signal }),
    (err) => err?.name === 'AbortError',
  );

  // Mid-yield fields mutation (> 4096 funcs) must trigger recomputation rather than caching hybrid index
  const count = 4100;
  const funcs = new Array(count);
  for (let i = 0; i < count; i++) funcs[i] = BigInt(0x10000 + i * 4);
  let calls = 0;
  const oldFields = {
    ownersOf: () => [],
  };
  const newFields = {
    ownersOf: () => [{ className: 'Reachability' }],
  };
  const app = {
    symbols: {
      gen: 1,
      funcs,
      nameAt: (addr) => {
        calls++;
        if (calls === 4096 && app.fields === oldFields) {
          app.fields = newFields;
        }
        return `sub_${addr.toString(16)}`;
      },
    },
    fields: oldFields,
  };
  const index = await libraryIndexFor(app);
  assert.equal(index.foldedCount, count, 'all functions should reflect newFields after stale recomputation');
});

// R2-T4-4: js/analysis/deobf/auto-analysis-queue.js — abort/stale in load/deobf/stl catch exits immediately without spurious errors or yield
test('R2-T4-4: auto-analysis-queue does not record spurious errors or yield when aborted during load/deobf/stl', async () => {
  const ac = new AbortController();
  let yieldCount = 0;
  const queue = createAutoAnalysisQueue({
    runDeobfuscationPass: async () => null,
    yieldFn: async () => { yieldCount++; },
  });

  const res = await queue.run({
    candidates: [
      { vaHex: '0x1000', score: 100 },
      { vaHex: '0x2000', score: 90 },
    ],
    loadCandidateInput: async () => {
      ac.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
    signal: ac.signal,
  });
  assert.equal(res.status, 'aborted');
  assert.equal(res.errors.length, 0, 'abort during load must not record a spurious error');
  assert.equal(res.skipped, 0, 'abort during load must not increment skipped');
  assert.equal(yieldCount, 0, 'abort during load must not await doYield');

  // Also verify abort during deobf stage does not record spurious error
  const ac2 = new AbortController();
  const queue2 = createAutoAnalysisQueue({
    runDeobfuscationPass: async () => {
      ac2.abort();
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    },
    yieldFn: async () => { yieldCount++; },
  });
  const res2 = await queue2.run({
    candidates: [{ vaHex: '0x3000', score: 100, cfg: { blocks: [] } }],
    signal: ac2.signal,
  });
  assert.equal(res2.status, 'aborted');
  assert.equal(res2.errors.length, 0, 'abort during deobf must not record a spurious error');
});

// R2-T4-5: js/analysis/types/core/sdk-batch-compiler.js:251 — null entry in params must not throw TypeError
test('R2-T4-5: gdtJsonToSdkIrUnit tolerates null parameter entries without throwing TypeError', () => {
  const doc = {
    moduleName: 'test-mod',
    functions: [
      {
        name: 'foo',
        returnType: 'int',
        params: [null, { type: 'uint64_t' }, 'void *'],
      },
    ],
  };
  let unit;
  assert.doesNotThrow(() => {
    unit = gdtJsonToSdkIrUnit(doc);
  });
  assert.equal(unit.functions.length, 1);
  assert.equal(unit.functions[0].paramHexTypes.length, 3);
});
