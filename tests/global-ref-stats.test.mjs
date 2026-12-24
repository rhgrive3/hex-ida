import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeGlobals } from '../js/ui/tools/globals.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { SymbolIndex } from '../js/symbols.js';
import { globalReferenceStats, clearGlobalReferenceStats } from '../js/analysis/global-ref-stats.js';

const regions = [
  { id:'text', kind:'section', exec:true, section:'__text', read:true, write:false, vmAddr:0x1000n, size:0x1000n },
  { id:'data', kind:'section', exec:false, section:'__data', name:'__DATA,__data', read:true, write:true, vmAddr:0x5000n, size:0x1000n },
];

function fixture(refTo, scanOptions = {}) {
  const text = regions[0];
  let scans = 0;
  const app = {
    symbols:new SymbolIndex({ funcs:new BigUint64Array([text.vmAddr]), functionStartsComplete:true, regions:[text] }),
    programRegions:() => [text],
    store:{ get:(key) => key === 'regions' ? regions : null },
    backend:{
      gen:0,
      scanProgram(regionId) {
        scans++;
        return Promise.resolve({
          regionId, vmAddr:text.vmAddr, complete:true,
          callFrom:new BigUint64Array(0), callTo:new BigUint64Array(0), callCount:0,
          refFrom:new BigUint64Array(Array.from({ length:refTo.length }, (_, i) => text.vmAddr + BigInt(4 * i))),
          refTo, refKind:new Uint8Array(refTo.length).fill(1), refCount:refTo.length,
          kinds:new Uint8Array(0), kindsCovered:0, words:0,
          ...scanOptions,
        });
      },
    },
  };
  installSharedAppArtifacts(app);
  return { app, get scans() { return scans; } };
}

test('global reference aggregation counts data targets once and reuses the completed artifact', async () => {
  const source = fixture(new BigUint64Array([0x5100n, 0x5100n, 0x5200n, 0x9000n]));
  const program = await source.app.ensureProgram();
  // Frequency calculation belongs to the producer, not a second scan of the
  // completed ProgramIndex. Make the old consumer-side scan fail explicitly.
  Object.defineProperty(program, 'refTo', { get() { throw new Error('consumer must not rescan references'); } });

  const first = await globalReferenceStats(program, regions);
  assert.equal(first.complete, true);
  assert.equal(first.scannedRefs, 4);
  assert.equal(first.counts.get(String(0x5100n)).refs, 2);
  assert.equal(first.counts.get(String(0x5200n)).refs, 1);
  assert.equal(first.counts.has(String(0x9000n)), false);

  const second = await globalReferenceStats(await source.app.ensureProgram(), regions);
  assert.equal(second, first);
  assert.equal(source.scans, 1, 'a complete result never starts another backend scan');
  clearGlobalReferenceStats(program);
});

test('source-capped reference input never becomes exact', async () => {
  const source = fixture(new BigUint64Array([0x5100n]), { refsCapped:true });
  const program = await source.app.ensureProgram();
  const result = await globalReferenceStats(program, regions);
  assert.equal(result.complete, false);
  assert.equal(result.reason, 'refs-source-capped');
  assert.equal(result.counts.get(String(0x5100n)).refs, 1, 'existing partial evidence remains useful');
  clearGlobalReferenceStats(program);
});

test('a wrapper without a producer aggregate never guesses from refTo', async () => {
  const incomplete = await globalReferenceStats({ get refTo() { throw new Error('must not rescan refs'); } }, regions);
  assert.equal(incomplete.complete, false);
  assert.equal(incomplete.reason, 'program-ref-aggregate-unavailable');
  assert.equal(incomplete.counts.size, 0);
});

test('consumer abort does not manufacture a result', async () => {
  const controller = new AbortController();
  controller.abort('closed');
  const program = { refCount:1, refTo:[0x5100n], graphCompleteness:{ complete:true } };
  await assert.rejects(globalReferenceStats(program, regions, { signal:controller.signal }), (error) => error?.name === 'AbortError');
  clearGlobalReferenceStats(program);
});

test('mergeGlobals normalizes exact addresses and skips invalid or duplicate rows', () => {
  const named = [{addr:'0x10', name:'named'}, {addr: true}, {addr:Number.MAX_SAFE_INTEGER + 1}];
  const stats = {counts:new Map([
    ['16',{addr:16n,refs:3}], ['dup',{addr:'0x10',refs:3}],
    ['32',{addr:'0x20',refs:5}], ['duplicate',{addr:32,refs:5}],
    ['bad',null], ['bad2',{addr:undefined,refs:4}], ['bad3',{addr:NaN,refs:4}],
  ])};
  const rows = mergeGlobals(named, stats);
  assert.deepEqual(rows.map(r => [r.addr,r.refs]), [[32n,5],[16n,3]]);
  assert.equal(rows[0].readable,'off_20');
});
