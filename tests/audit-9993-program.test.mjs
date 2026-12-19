import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgramIndex, KIND, mergeProgramScans } from '../js/program.js';
import { SymbolIndex } from '../js/symbols.js';
import { createAppAnalysisQueryAdapter } from '../js/analysis/query/app-adapter.js';

// Pre-supplied numeric records only: do not rely on a decoder, fixture binary or worker.
function records(sites = [8n, 16n, 24n]) {
  const targets = sites.map((_, i) => BigInt(50 + i));
  return {
    vmAddr: 0n, regionId: 'one',
    callFrom: BigUint64Array.from(sites), callTo: BigUint64Array.from(targets),
    refFrom: BigUint64Array.from(sites), refTo: BigUint64Array.from(targets),
    refKind: Uint8Array.from(sites, (_, i) => i % 220),
  };
}

test('A merged unsorted prefix keeps duplicate-site order and all paired columns', () => {
  const scan = { ...records([24n, 8n, 8n, 0n]), callCount: 3, refCount: 3 };
  const before = structuredClone(scan);
  const out = mergeProgramScans([scan]);
  assert.deepEqual([...out.callFrom], [8n, 8n, 24n]);
  assert.deepEqual([...out.callTo], [51n, 52n, 50n]);
  assert.deepEqual([...out.refFrom], [8n, 8n, 24n]);
  assert.deepEqual([...out.refTo], [51n, 52n, 50n]);
  assert.deepEqual([...out.refKind], [1, 2, 0]);
  assert.deepEqual(scan, before);
});

test('Region cap selects a prefix before sorting; call kinds follow their own records', () => {
  const a = { ...records([24n, 8n]), callKind: ['tail', 'direct'] };
  const b = { ...records([12n, 4n]), vmAddr: 4n, regionId: 'two', callKind: [2, 1] };
  const out = mergeProgramScans([b, a], { limits: { calls: 3, refs: 3 } });
  assert.deepEqual([...out.callFrom], [8n, 12n, 24n]);
  assert.deepEqual([...out.callKind], [0, 2, 1]);
  assert.deepEqual([...out.refKind], [1, 0, 0]);
  assert.equal(out.callsCapped, true);
  assert.equal(out.refsCapped, true);
});

test('Large subarray merge agrees with stable 64-bit tuple order', () => {
  const keys = Array.from({length: 270}, (_, i) => BigInt((269 - i) % 89) * 0x0101010101010101n);
  const scan = records(keys);
  const view = BigUint64Array.from([0n, ...keys, 42n]).subarray(1, 271);
  const out = mergeProgramScans([{ ...scan, callFrom: view, refFrom: view }]);
  const expected = keys.map((k, i) => [k, BigInt(50 + i), i % 220])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const actual = Array.from(out.refFrom, (k, i) => [k, out.refTo[i], out.refKind[i]]);
  assert.deepEqual(actual, expected);
  assert.deepEqual(out.callFrom, out.refFrom);
  assert.deepEqual(out.callTo, out.refTo);
});

test('Coverage counts are finite, whole, and clipped to the actual payload', () => {
  const region = { vmAddr: 0n, words: 3.9, kindsCovered: 7, kinds: Uint8Array.of(KIND.LOAD) };
  const merged = mergeProgramScans([region, { vmAddr: 32n, words: Infinity, kindsCovered: Infinity }]);
  assert.equal(merged.words, 3);
  assert.equal(merged.kindsCovered, 1);
  assert.deepEqual(merged.kindRegions.map(k => [k.words, k.kindsCovered]), [[3, 1], [0, 0]]);
  for (const input of [region, { kindRegions: [region] }, merged]) {
    const index = new ProgramIndex(input);
    assert.equal(index.words, 3);
    assert.equal(index.kindsCovered, 1);
    assert.equal(index.statsOf(0n, 4n).covered, true);
    const stats = index.statsOf(0n, 12n);
    assert.deepEqual([stats.total, stats.load, stats.covered], [1, 1, false]);
  }
});

test('A shorter payload cannot inflate a transported coverage claim', () => {
  const index = new ProgramIndex({ words: 4, kindsCovered: 4, kinds: Uint8Array.of(KIND.LOAD, KIND.STORE) });
  const stats = index.statsOf(0n, 16n);
  assert.deepEqual([stats.covered, stats.total, stats.memory], [false, 2, 2]);
});

test('Equivalent numeric inputs agree across source and target ranges', () => {
  const index = new ProgramIndex(records());
  for (const address of [50, 50n, '50', '0x32']) {
    assert.deepEqual(index.callSitesTo(address).map(e => e.site), [8n]);
    assert.deepEqual(index.refSitesTo(address, 2).map(e => e.site), [8n, 16n]);
    assert.deepEqual(index.functionsReferencing(address, 2).map(e => e.site), [8n, 16n]);
  }
  for (const start of [8, 8n, '8', '0x8']) {
    assert.deepEqual(index.refsFrom(start, '0x18').map(e => e.site), [8n, 16n]);
  }
});

test('Invalid start cannot widen a range to every row or invoke object coercion', () => {
  const index = new ProgramIndex(records());
  for (const start of [null, undefined, 'abc', -1n, 2.25, [], NaN, { valueOf() { throw Error('coerced'); } }]) {
    assert.equal(index.refsFrom(start, 100n).length, 0);
  }
});

test('A malformed explicit end is distinct from the open-ended query', () => {
  const index = new ProgramIndex(records());
  assert.deepEqual(index.refsFrom(8n, null).map(e => e.site), [8n, 16n, 24n]);
  for (const end of ['bogus', -1n, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const result = index.refsFrom(8n, end);
    assert.equal(result.length, 0);
    assert.equal(result.complete, false);
  }
  const pending = new ProgramIndex({ ...records(), refsCapped: true });
  assert.equal(pending.refsFrom('?', 10n).capped, true);
  assert.equal(pending.refsFrom('?', 10n).reason, 'program-analysis-incomplete');
  const limited = index.refsFrom(8n, null, 1);
  assert.equal(limited.queryLimited, true);
  assert.equal(limited.reason, 'query-limit');
});

test('An unknown end does not fold an unowned gap into the last known owner', () => {
  const symbols = new SymbolIndex({ funcs: BigUint64Array.of(8n, 16n) });
  const index = new ProgramIndex(records(), symbols);
  assert.deepEqual(index.calleesOf(8n).map(row => row.site), [8n]);
  const bounded = index.calleesOf(16n);
  assert.deepEqual(bounded.map(row => row.site), [16n]);
  assert.equal(bounded.complete, false);
  assert.equal(bounded.reason, 'function-end-unproven');
  assert.deepEqual(index.calleesOf(16n, 28n).map(row => row.site), [16n, 24n]);
  assert.deepEqual(new ProgramIndex(records()).calleesOf(16n).map(row => row.site), [16n, 24n]);
});

test('Positional and options limits are honored with a null range end', () => {
  const index = new ProgramIndex(records());
  for (const result of [index.calleesOf(8n, null, 1), index.calleesOf(8n, null, {limit: 1})]) {
    assert.equal(result.length, 1);
    assert.equal(result.queryLimited, true);
    assert.equal(result.complete, false);
  }
});

test('A candidate-only query uses the same open-ended ownership and explicit range', () => {
  const symbols = new SymbolIndex({ funcs: BigUint64Array.of(8n, 16n) });
  const index = new ProgramIndex({
    refFrom: BigUint64Array.of(16n, 24n), refTo: BigUint64Array.of(8n, 8n), refKind: Uint8Array.of(0, 0),
  }, symbols);
  const include = ['address-taken'];
  const bounded = index.calleesOf(16n, { include });
  assert.deepEqual(bounded.map(e => e.count), [1]);
  assert.equal(bounded.reason, 'function-end-unproven');
  const explicit = index.calleesOf(16n, { include, end: 28n });
  assert.deepEqual(explicit.map(e => e.count), [2]);
  assert.equal(explicit.complete, true);
});

test('Application pagination preserves merged order and resumes at the next distinct row', async () => {
  const program = new ProgramIndex(mergeProgramScans([records([24n, 16n, 8n, 32n])]));
  const api = createAppAnalysisQueryAdapter({
    ensureProgram: async () => program,
    validatedFunctionRange: () => ({
      ok: true, start: 8n, end: 28n, complete: true, region: { id: 'one', vmAddr: 0n, size: 40n, exec: true },
    }),
    store: { get: () => null },
  });
  const first = await api.callees({}, 8n, { offset: 0, limit: 2 });
  assert.equal(first.page.next, 2);
  const last = await api.callees({}, 8n, { offset: first.page.next, limit: 2 });
  assert.equal(last.page.next, null);
  assert.deepEqual([...first.value, ...last.value].map(row => row.site), [24n, 16n, 8n]);
});
