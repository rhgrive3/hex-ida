import assert from 'node:assert/strict';
import test from 'node:test';
import { compileGoal } from '../js/goalc.js';
import { __demandDrivenInternalsForTests } from '../js/analysis/demand-driven-runtime.js';
import { ProgramIndex } from '../js/program.js';
import { rankCandidates } from '../js/rank.js';
import { AMOUNT, foldShapes, SHAPE } from '../js/shapes.js';
import { SymbolIndex } from '../js/symbols.js';

function rank({ base, limit = 40, id = 'score', count = 1, flags = SHAPE.INCREASE,
  rangeGap = false, hasIdentity = true, name = null }) {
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
  return rankCandidates({ goal:compileGoal(id === 'network' ? 'network' : 'increase kiln reserve', {presetId:id === 'custom' ? null : id}).goal, strings:[], symbols, program, region:code, shapes, limit });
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

test('directional supplement does not enlarge the display limit and reports a capped field sample', () => {
  const r = rank({base:0x35000n, count:15, limit:1, hasIdentity:false});
  assert.equal(r.candidates.length, 1);
  assert.ok(r.total <= 8);
  assert.ok(r.notes.includes('increase-shapes-capped'));
  assert.ok(r.candidates[0].confidence < 0.10);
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
