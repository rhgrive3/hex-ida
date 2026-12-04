import assert from 'node:assert/strict';
import test from 'node:test';
import { runWasmStructuralAnalysis } from '../../../js/analysis/wasm-suite.js';
import { initHexEngineWasmAsync } from '../../../js/core/hex-engine-bridge.js';
import { mergeProgramScans, ProgramIndex } from '../../../js/program.js';

const caller = 0x1000n;
const tailTarget = 0x2000n;
const indirectTarget = 0x3000n;
const site = caller + 8n;
const symbols = {
  functionCount: 3,
  functionAt(address) {
    return [caller, tailTarget, indirectTarget].map((start) => ({ start, end: start + 0x40n }))
      .find(({ start, end }) => address >= start && address < end) ?? null;
  },
  nameAt() { return null; },
};
const region = { id: 'text', vmAddr: caller, size: 0x40n };
const scan = {
  regionId: region.id, vmAddr: region.vmAddr,
  callFrom: BigUint64Array.of(caller + 4n), callTo: BigUint64Array.of(tailTarget),
  callKind: Uint8Array.of(1),
  indirectResolvedCalls: [{ from: caller, to: indirectTarget, site, how: 'constant-target' }],
};
const summary = (rows) => rows.map(({ from, to, site, kind, confidence, evidence }) =>
  ({ from, to, site, kind, confidence, evidenceSite: evidence?.site, how: evidence?.how }));

for (const multipleRegions of [false, true]) {
  test(`scan merge retains call kind and evidence (${multipleRegions ? 'multiple regions' : 'one region'})`, () => {
    const empty = { regionId: 'text2', vmAddr: 0x4000n };
    const scans = multipleRegions ? [empty, scan] : [scan];
    const regions = multipleRegions ? [region, { id: empty.regionId, vmAddr: empty.vmAddr, size: 0x40n }] : [region];
    const graph = new ProgramIndex(mergeProgramScans(scans, { regions }), symbols, region);
    const observed = [...summary(graph.callersOf(tailTarget)), ...summary(graph.callersOf(indirectTarget))];
    assert.deepEqual(observed, [
      { from: caller, to: tailTarget, site: caller + 4n, kind: 'tail', confidence: 'proven',
        evidenceSite: caller + 4n, how: 'tail-branch' },
      { from: caller, to: indirectTarget, site, kind: 'indirect-resolved', confidence: 'proven',
        evidenceSite: site, how: 'constant-target' },
    ]);
  });
}

test('a missing expected region stays incomplete in both directions', () => {
  const merged = mergeProgramScans([scan], {
    regions: [region, { id: 'unscanned', vmAddr: 0x4000n, size: 0x40n }],
  });
  const graph = new ProgramIndex(merged, symbols, region);
  assert.equal(merged.completeness.complete, false);
  assert.ok(merged.completeness.reasons.includes('program-region-unscanned:unscanned'));
  assert.equal(graph.edgesOf(tailTarget, { direction: 'in' }).complete, false);
  assert.equal(graph.edgesOf(caller, { direction: 'out' }).complete, false);
});

test('incoming and outgoing queries agree on a proven resolved indirect edge', () => {
  // Use the index directly so a merge regression cannot mask this failure.
  const graph = new ProgramIndex(scan, symbols, region);
  const incoming = graph.edgesOf(indirectTarget, { direction: 'in' });
  const outgoing = graph.edgesOf(caller, { direction: 'out', include: ['indirect-resolved'] });
  assert.equal(incoming.length, 1);
  assert.deepEqual(summary(outgoing), summary(incoming));
  assert.equal(outgoing.complete, incoming.complete);
});

test('a short explicit kind column cannot produce a complete proven graph', () => {
  const missingKind = { ...scan, callKind: new Uint8Array(0), indirectResolvedCalls: [] };
  const merged = mergeProgramScans([missingKind], { regions: [region] });
  const result = new ProgramIndex(merged, symbols, region).edgesOf(tailTarget, { direction: 'in' });
  assert.deepEqual({ complete: result.complete, kinds: result.map((edge) => edge.kind) },
    { complete: false, kinds: [] },
    'the untyped edge must not be promoted and the coverage loss must reach the query');
});

test('WASM structural input includes resolved calls and excludes address-taken candidates', async () => {
  await initHexEngineWasmAsync();
  const candidate = 0x4000n;
  const wasmSymbols = { ...symbols, funcs: BigUint64Array.of(caller, tailTarget, indirectTarget, candidate) };
  const graph = new ProgramIndex({
    ...scan, refFrom: BigUint64Array.of(caller + 12n), refTo: BigUint64Array.of(candidate), refKind: Uint8Array.of(0),
  }, wasmSymbols, region);
  assert.equal(graph.edgesOf(candidate, { include: ['address-taken'] }).length, 1,
    'fixture must expose a real candidate edge');
  const { callgraph } = runWasmStructuralAnalysis({ program: graph, symbols: wasmSymbols });
  assert.equal(callgraph?.engine, 'wasm');
  const edges = Array.from(callgraph.edgeSrc, (from, i) => [callgraph.nodes[from], callgraph.nodes[callgraph.edgeDst[i]]]);
  assert.deepEqual(edges, [[caller, tailTarget], [caller, indirectTarget]]);
});
