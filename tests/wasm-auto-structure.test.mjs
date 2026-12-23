import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateClassFields } from '../js/analysis/cxx/class-field-aggregator.js';
import { discoverCocitationHubClusters } from '../js/analysis/cocitation-clusters.js';
import { autoStructure } from '../js/analysis/auto-structure-wasm.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

const automatic = { autoStructure, autoWasm: true };
const origin = 0x8200000000000000n;

function compareFields(opts) {
  const result = aggregateClassFields({ ...opts, ...automatic });
  assert.deepEqual(result, aggregateClassFields(opts));
  return result;
}

test('REG-AUTO-FIELD: primary owner, duplicates across windows, width votes and Unicode ties', () => {
  const methods = Array.from({ length: 18 }, (_, i) => ({ fnVa: origin + BigInt(i) }));
  const a = methods[0].fnVa, b = methods[1].fnVa;
  const cxxRtti = {
    classes: [
      { className: ' App ', methods: [{ fnVa: a, isPrimaryOwner: false }, ...methods, ...Array(33000).fill(methods[0])] },
      { className: 'Other', methods: [methods[1]] },
    ],
    byFunction: new Map([[a, { primaryOwner: 'App' }], [b, { primaryOwner: 'Other' }]]),
  };
  const accessesByFunc = new Map(methods.map(({ fnVa }) => [fnVa, [
    { offset: 32, width: 4, typeHint: '🐞', kind: 'store' },
    { offset: 32, width: 8, typeHint: '日本語', kind: 'read_write' },
    { offset: -1, width: 16 }, { offset: 1.2 }, { offset: 268435457n },
  ]]));
  accessesByFunc.get(a).push(...Array(19000).fill({ kind: 'write', offset: 24n, width: 3, typeHint: '?' }));
  const report = compareFields({ cxxRtti, accessesByFunc });
  assert.equal(report.layouts.get('App').methodCount, 17);
  const [first, second] = report.layouts.get('App').fields;
  assert.equal(first.writes, 19000);
  assert.equal(first.confidence, 'medium');
  assert.equal(second.sampleFunctions.length, 8);
  assert.equal(second.width, 8);
  assert.equal(second.typeHint, '日本語');
  for (const maxClasses of [0, 1, 2]) compareFields({ cxxRtti, accessesByFunc, maxClasses });
});

test('REG-AUTO-RANGE: preserve normalized bounds, explicit gaps and the final table window', () => {
  const functions = Array.from({ length: 66000 }, (_, i) => {
    const start = origin + BigInt((65999 - i) * 64);
    return { start, end: start + 48n };
  });
  const byFunction = {
    _forEachPrimary(fn) {
      for (const p of [0, 463, 464, 65999]) fn(functions[p].start, 'A');
    },
  };
  const hits = [0, 463, 464, 65999].flatMap(p => [4, 48, 50].map(x => ({
    loadOff: functions[p].start - origin + BigInt(x), disp: 16, width: 8, isFloat: true,
  })));
  const opts = { cxxRtti: { byFunction }, rmw: { hits, truncated: true }, textVa: origin, functions };
  const report = compareFields(opts);
  assert.equal(report.layouts.get('A').fields[0].writes, 4);
  assert.equal(report.completeness, 'partial');
  const overflow = aggregateClassFields({
    ...automatic, textVa: 0xfffffffffffffff0n, functions: [1n],
    cxxRtti: { classes: [{ className: 'A', methods: [{ fnVa: 1n }] }] },
    x86Rmw: [{ loadOff: 18n, disp: 3 }],
  });
  assert.equal(overflow.layouts.size, 0);
});

function graph() {
  const refs = [], ranges = new Map(), edges = new Map(), incoming = new Map(), byFunction = new Map();
  const add = (va, size, targets = []) => {
    ranges.set(va, { start: va, end: va + BigInt(size) });
    edges.set(va, targets.map(addr => ({ addr })));
  };
  for (let k = 0; k < 5; ++k) {
    const hub = origin + 0x100000n * BigInt(k + 1);
    const children = Array.from({ length: 7 }, (_, i) => hub + BigInt(i + 1) * 0x1000n);
    const [low, high, shared] = [hub - 0x100n, hub - 0x200n, hub - 0x300n];
    incoming.set(high, 500);
    incoming.set(shared, 8);
    incoming.set(low, 3);
    for (const va of [low, high, shared]) add(va, 32);
    for (let i = 0; i < children.length; ++i) {
      const targets = i < 3 ? [low, low, shared, high, children[6]] : [high, shared];
      add(children[i], 128, targets);
    }
    const anchors = ['あ', 'z', 'b', '1', '😃', 'A'];
    for (let i = 0; i < anchors.length; ++i) {
      const from = hub - 0x2000n - BigInt(i) * 256n;
      add(from, 128);
      refs.push({ from, to: hub | 1n }, { from, to: high });
      byFunction.set(from, { primaryOwner: anchors[i] });
    }
    add(hub, 513 + (k % 3) * 110, [...children.slice(0, 6).reverse(), hub, low, high, hub + 0x50000n]);
  }
  const program = {
    symbols: { functionCount: 4000, isFunctionStart: va => ranges.has(va) },
    functionStartOf: va => ranges.get(va)?.start,
    functionRange: va => ranges.get(va),
    callCountOf: va => incoming.get(va) ?? 1,
    calleesOf: va => edges.get(va),
    refFrom: BigUint64Array.from(refs.map(x => x.from)),
    refTo: BigUint64Array.from(refs.map(x => x.to)),
  };
  return { program, cxxRtti: { byFunction } };
}

test('REG-AUTO-SHARED: helper votes, two hops, stable ties, fan-in cutoff and every budget prefix', () => {
  const data = graph();
  const run = (extra, left) => discoverCocitationHubClusters({
    ...data, maxClusters: 3, ...extra, budget: { trySpend: () => --left >= 0 },
  });
  const complete = run(automatic, Infinity);
  assert.equal(complete.stats.clustersFound, 5);
  assert.equal(complete.stats.excludedHighFanInCount, 5);
  assert.equal(complete.clusters[0].members.at(-1).hops, 2);
  assert.equal(complete.clusters[0].subClusters[1].sharedCount, 3);
  for (let i = 0; i < 150; ++i) assert.deepEqual(run(automatic, i), run({}, i));
  for (const opts of [
    { maxMembersPerHub: 3, maxSubClusters: 1 }, { maxMembersPerHub: 0 },
    { maxFanInAbsolute: 5 }, { minHubBytes: 700 }, { maxFanInRatio: 0.00001 },
  ]) assert.deepEqual(run({ ...automatic, ...opts }, Infinity), run(opts, Infinity));
});

test('automatic structure analysis cannot silently switch engines or overrun scratch', () => {
  const ex = getHexEngineExports();
  const p = ex.hex_engine_scratch_alloc(64);
  try {
    for (let op = 1; op <= 12; ++op) {
      assert.equal(ex.hex_auto_structure(p, 4, op, 0xffffffff, 0xffffffff, 0), -1);
      assert.equal(ex.hex_auto_structure(p + 1, 32, op, 0, 0, 0), -1);
    }
  } finally { ex.hex_engine_scratch_reset(); }
  const saved = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    for (const fn of [aggregateClassFields, discoverCocitationHubClusters]) {
      assert.throws(() => fn({ autoWasm: true }), { code: 'AUTO_WASM_REQUIRED' });
      assert.throws(() => fn(automatic), { code: 'AUTO_WASM_REQUIRED' });
    }
  } finally {
    if (saved == null) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = saved;
  }
});
