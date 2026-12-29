import assert from 'node:assert/strict';
import test from 'node:test';
import { compileGoal } from '../js/goalc.js';
import { __demandDrivenInternalsForTests } from '../js/analysis/demand-driven-runtime.js';
import { ProgramIndex } from '../js/program.js';
import { rankCandidates } from '../js/rank.js';
import { AMOUNT, foldShapes, SHAPE } from '../js/shapes.js';
import { SymbolIndex } from '../js/symbols.js';

function fixture({ base, count = 1, flags = SHAPE.INCREASE, rangeGap = false, hasIdentity = true, name = null }) {
  const code = { vmAddr:base, size:0x180n };
  const next = { vmAddr:base + 0x180n, size:0x100n };
  const starts = [base, base + 0x80n, base + 0x180n, base + 0x220n];
  if (count > 1) for (let i = 1; i < count; i++) starts.push(base + 0x80n + BigInt(i * 4));
  starts.sort((a,b) => a < b ? -1 : a > b ? 1 : 0);
  const ends = rangeGap ? new BigUint64Array([base + 0x4n, 0n, 0n, 0n]) : undefined;
  const symbols = new SymbolIndex({
    funcs:starts, funcEnds:ends, regions:[code,next],
    ...(name ? { addrs:new BigUint64Array([base]), names:[name], kinds:new Uint8Array([1]) } : {}),
  });
  const program = new ProgramIndex({ regions:[code,next] }, symbols, code);
  const addresses = count === 1 ? [base + 0x14n] : [base + 0x14n, ...starts.slice(1,count)];
  const shapes = foldShapes({
    count, addr:new BigUint64Array(addresses),
    disp:Uint32Array.from({length:count}, (_, i) => 0x34 + 4 * i),
    size:new Uint8Array(count).fill(4),
    flags:new Uint8Array(count).fill(flags),
    amtKind:new Uint8Array(count).fill(AMOUNT.IMM),
    ...(hasIdentity ? { baseIdentity:new BigUint64Array(count).fill(0x41n) } : {}),
  });
  return { symbols, program, region:code, shapes };
}

const goalFor = (id) => compileGoal(id === 'network' ? 'network' : 'increase kiln reserve', {presetId:id === 'custom' ? null : id}).goal;

function rank({ limit = 40, id = 'score', ...spec }) {
  return rankCandidates({ goal:goalFor(id), strings:[], ...fixture(spec), limit });
}

test('increase-only RMW sites in anonymous functions are weak leads, independent of layout', () => {
  for (const base of [0x1000n, 0x56780n]) {
    const r = rank({base});
    assert.equal(r.candidates.length, 1);
    const [hit] = r.candidates;
    assert.equal(hit.addr, base);
    assert.equal(hit.structuralOnly, true);
    assert.equal(hit.reasons[0].kind, 'inference');
    assert.equal(hit.reasons[0].detail.site, base + 0x14n);
    assert.equal(hit.reasons[0].detail.rangeKnown, false);
    assert.ok(hit.confidence < 0.20);
  }
});

test('no inferred function in an explicit gap; no non-increase or cross-object stand-ins', () => {
  const base = 0x22000n;
  for (const change of [
    {rangeGap:true}, {flags:0}, {flags:SHAPE.DECREASE},
    {flags:SHAPE.INCREASE | SHAPE.CROSS}, {id:'network'},
  ]) assert.equal(rank({base, ...change}).total, 0);
});

const CAPPED_SAMPLE = { capped:true, reason:'increase-shapes-capped', limit:{ fields:8, sitesPerField:8 } };

test('directional supplement does not enlarge the display limit and reports a capped field sample', () => {
  const r = rank({base:0x35000n, count:15, limit:1, hasIdentity:false});
  assert.equal(r.candidates.length, 1);
  assert.ok(r.total <= 8);
  assert.deepEqual(r.leadSampling, CAPPED_SAMPLE);
  assert.ok(!r.notes.includes('increase-shapes-capped'), 'lead sampling is not a scan note');
  assert.ok(r.candidates[0].confidence < 0.10);
  assert.equal(rank({base:0x35000n, count:3, hasIdentity:false}).leadSampling, null);
});

async function investigateCappedLeads(id, { swiftResult, omitMetadata = false }) {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const evidence = fixture({base:0x35000n, count:15, hasIdentity:false});
  // An applicable Swift metadata producer must finish independently of the
  // already-complete string/program/shape evidence. Do not fabricate the
  // aggregate completeness in a prepareGoal stub (#10223).
  const swiftRegion = { id:'swift-types', section:'__swift5_types', vmAddr:0x39000n, size:4n };
  const options = { budget:{ pinpoint:0 } };
  let producerCalls = 0;
  const app = {
    backend:{ gen:1 }, symbols:evidence.symbols, program:evidence.program, shapes:evidence.shapes,
    stringIndex:Object.assign([], { complete:true }),
    store:{ get:key => key === 'regions' ? [swiftRegion] : null },
    codeRegion:() => evidence.region,
    async ensureSwift(producerOptions) {
      producerCalls++;
      assert.equal(producerOptions.budget, options.budget);
      this.swiftModel = swiftResult;
      return swiftResult;
    },
    analysisQueries:{ snapshot:async () => ({ snapshotId:'capped' }), binaryInfo:async () => ({}) },
  };
  const service = new InvestigationService(app);
  service.buildProgram = async () => evidence.program;
  // Isolate the unavailable-collector boundary in a separate negative
  // control. All other cases exercise the real metadata collector.
  if (omitMetadata) service.ensureMetadata = async () => null;
  const result = await service.investigate(goalFor(id), options);
  assert.equal(producerCalls, omitMetadata ? 0 : 1, id);
  return result;
}

function assertCappedResult(result, id) {
  assert.deepEqual(result.leadSampling, CAPPED_SAMPLE, id);
  assert.deepEqual(result.ranked.leadSampling, CAPPED_SAMPLE, id);
  const leads = result.candidates.filter(c => c.structuralOnly);
  assert.ok(leads.length > 0 && leads.length <= 8, id);
}

test('a capped lead sample leaves the confirmed-match scan complete and consistent', async () => {
  for (const id of ['score', 'custom']) {
    const swiftResult = Object.freeze({ complete:true, types:[] });
    const result = await investigateCappedLeads(id, { swiftResult });
    assert.equal(result.context.metadata.complete, true, id);
    assert.strictEqual(result.context.metadata.swift, swiftResult, id);
    assert.deepEqual(result.completeness, { complete:true, reasons:[], lanes:[] }, id);
    assertCappedResult(result, id);
    for (const c of result.candidates) {
      assert.equal(c.completeness, 'complete', id);
      assert.deepEqual(c.missing, [], id);
    }
  }
});

test('REG-SWIFT-COVERAGE: tables that cannot be projected do not make read metadata partial', async () => {
  const result = await investigateCappedLeads('custom', { swiftResult:{ complete:false, coverage:{ complete:true, witnessTablesSkipped:514 } } });
  assert.deepEqual(result.completeness, { complete:true, reasons:[], lanes:[] });
});

test('capped leads stay available but cannot hide missing or incomplete required metadata', async () => {
  for (const id of ['score', 'custom']) {
    for (const [input, reason] of [
      [{ omitMetadata:true }, 'metadata-unavailable'],
      [{ swiftResult:null }, 'swift-metadata-unavailable'],
      [{ swiftResult:{ complete:false } }, 'swift-metadata-incomplete'],
      // REG-SWIFT-COVERAGE: an unread record stays a gap.
      [{ swiftResult:{ complete:false, coverage:{ complete:false } } }, 'swift-metadata-incomplete'],
    ]) {
      const label = id + ':' + reason;
      const result = await investigateCappedLeads(id, input);
      assert.deepEqual(result.completeness, {
        complete:false,
        reasons:[reason],
        lanes:[{ lane:'metadata', reasons:[reason] }],
      }, label);
      assertCappedResult(result, label);
      for (const c of result.candidates) {
        assert.equal(c.completeness, 'partial', label);
        assert.deepEqual(c.missing, [reason], label);
      }
    }
  }
});

test('explicit growth works for another entity, while a named UI distractor is excluded', () => {
  const base = 0x134320n;
  const unknown = rank({base, id:'custom'});
  assert.equal(unknown.candidates[0]?.addr, base);
  assert.equal(unknown.candidates[0]?.structuralOnly, true);
  assert.deepEqual(unknown.semanticCandidates, []);
  assert.equal(rank({base, name:'-[TileView draw:]'}).total, 0);
});

test('earlier decrements do not hide the separately sampled add-and-write-back sites', () => {
  const addresses = Array.from({length:9}, (_, i) => BigInt(i * 4 + 0x144));
  const flags = new Uint8Array(9).fill(SHAPE.DECREASE);
  flags[8] = SHAPE.INCREASE;
  const shapes = foldShapes({
    count:9, addr:new BigUint64Array(addresses), disp:new Uint32Array(9).fill(0x30),
    size:new Uint8Array(9).fill(4), flags, amtKind:new Uint8Array(9).fill(AMOUNT.IMM),
  });
  const entry = [...shapes.values()][0];
  assert.equal(entry.sites.length, 8);
  assert.deepEqual(entry.increaseSites, [{addr:addresses[8]}]);
});

test('cross-region merging retains the directional sample without mutating the region caches', () => {
  const part = (base, count) => foldShapes({
    count, addr:BigUint64Array.from({length:count}, (_, i) => base + BigInt(4 * i)),
    disp:new Uint32Array(count).fill(0x30), size:new Uint8Array(count).fill(4),
    flags:new Uint8Array(count).fill(SHAPE.INCREASE),
    amtKind:new Uint8Array(count).fill(AMOUNT.IMM), baseIdentity:new BigUint64Array(count).fill(3n),
  });
  const a = part(0x144n, 3), b = part(0x244n, 6);
  const merged = __demandDrivenInternalsForTests.mergeShapeMaps([a, b]);
  const entry = [...merged.values()][0];
  assert.equal(entry.increaseSites.length, 8);
  assert.equal(entry.increaseSitesCapped, true);
  assert.equal([...a.values()][0].increaseSites.length, 3);
  assert.equal([...b.values()][0].increaseSites.length, 6);
});
