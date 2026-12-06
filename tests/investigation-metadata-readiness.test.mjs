import test from 'node:test';
import assert from 'node:assert/strict';
import { InvestigationService, compiledPinGoalDigest } from '../js/analysis/investigation-service.js';
import { compileGoal } from '../js/goalc.js';

const textVa = 0x100010000n;
const nameVa = 0x100020000n;
const dataVa = 0x100030000n;
const SECTION_OFFSET = 0x80000;
const goal = {
  id:'custom', text:'Widget', expects:{},
  strong:[/Widget/i], weak:[],
};

function fixture(architecture = 'arm64') {
  const ilp32 = architecture === 'arm64_32';
  const textVa = ilp32 ? 0x10000n : 0x100010000n;
  const nameVa = ilp32 ? 0x20000n : 0x100020000n;
  const dataVa = ilp32 ? 0x30000n : 0x100030000n;
  const ptrSize = ilp32 ? 4 : 8;
  const namesOffset = SECTION_OFFSET;
  const dataOffset = namesOffset + 0x100;
  const bytes = new Uint8Array(dataOffset + 0x100);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode('6Widget'), namesOffset);
  const writePtr = (offset, value) => ilp32
    ? view.setUint32(offset, Number(value), true)
    : view.setBigUint64(offset, value, true);
  writePtr(dataOffset + 0x20, ilp32 ? 0x80000001n : 0x8000000000000001n);
  writePtr(dataOffset + 0x20 + ptrSize, nameVa);
  writePtr(dataOffset + 0x50 - ptrSize, dataVa + 0x20n);
  for (let i = 0; i < 3; i++) writePtr(dataOffset + 0x50 + i * ptrSize, textVa + BigInt(i * 4));
  const regions = [
    { id:'text', exec:true, vmAddr:textVa, size:0x100n, fileOffset:0n, segment:'__TEXT', section:'__text' },
    { id:'name', exec:false, vmAddr:nameVa, size:0x100n, fileOffset:BigInt(namesOffset), segment:'__TEXT', section:'__cstring' },
    { id:'data', exec:false, vmAddr:dataVa, size:0x100n, fileOffset:BigInt(dataOffset), segment:'__DATA_CONST', section:'__const' },
  ];
  const reads = [];
  const blob = new Blob([bytes]);
  const backend = {
    gen:1,
    file:{ size:blob.size, slice(start, end) {
      reads.push([start, end]);
      return blob.slice(start, end);
    } },
  };
  const symbols = {
    gen:1,
    nameAt:() => null,
    functionAt:addr => ({ start:addr, end:addr + 4n }),
    isFunctionStart:addr => addr >= textVa && addr < textVa + 12n && addr % 4n === 0n,
  };
  const program = {
    symbols, gen:1, graphCompleteness:{ complete:true },
    callsOf:() => [], callersOf:() => [], calleesOf:() => [], stringsOf:() => [],
    callCountOf:() => 0, statsOf:() => ({ total:1 }), functionRange:addr => symbols.functionAt(addr),
  };
  let sliceIndex = 0;
  const app = {
    backend, symbols, program, fields:null,
    store:{ get(key) {
      return ({ regions, sliceIndex, architecture })[key] ?? null;
    } },
    imageBase:ilp32 ? 0n : 0x100000000n,
    codeRegion:() => regions[0],
    analysisQueries:{
      snapshot:async () => ({ snapshotId:`synthetic-${sliceIndex}` }),
      binaryInfo:async () => ({}),
    },
  };
  const service = new InvestigationService(app);
  service.buildProgram = async () => program;
  const strings = Object.assign([], { complete:true });
  service.collectStrings = async () => strings;
  return { service, app, reads, switchSlice:() => { sliceIndex++; } };
}

test('cold goal ranks with recovered synthetic RTTI and reuses it for the same slice', async () => {
  const { app, reads, service } = fixture();
  const result = await service.investigate(goal, { budget:{ pinpoint:0 } });
  const rtti = result.context.cxxRtti;
  assert.equal(rtti.byFunction.get(textVa)?.primaryOwner, 'Widget');
  assert.ok(result.candidates.some(c => c.addr === textVa && c.classOwner === 'Widget'));
  assert.ok(reads.length > 0 && reads.every(([start]) => start >= SECTION_OFFSET), 'no executable content read');
  const readCount = reads.length;
  const repeat = await service.prepareGoal(goal);
  assert.strictEqual(repeat.cxxRtti, rtti);
  assert.equal(reads.length, readCount);
  assert.equal(app.autoReport, undefined, 'does not start or publish an overview');
});

test('cached RTTI cannot cross a slice change or be used with a stale snapshot', async () => {
  const { service, app, reads, switchSlice } = fixture();
  const original = await service.prepareGoal(goal);
  const readCount = reads.length;
  switchSlice();
  const next = await service.prepareGoal(goal);
  assert.notStrictEqual(next.cxxRtti, original.cxxRtti);
  assert.ok(reads.length > readCount);
  app.analysisQueries.snapshot = async () => {
    switchSlice();
    return { snapshotId:'stale' };
  };
  await assert.rejects(service.prepareGoal(goal), { code:'ANALYSIS_SNAPSHOT_STALE' });
});

test('cancelling one RTTI consumer does not abort another consumer or lose its cache', async () => {
  const { service, app, reads } = fixture();
  const dataSlice = app.backend.file.slice;
  const controller = new AbortController();
  app.backend.file.slice = (start, end) => {
    controller.abort();
    return dataSlice(start, end);
  };
  const cancelled = service.prepareGoal(goal, { signal:controller.signal });
  const surviving = service.prepareGoal(goal);
  await assert.rejects(cancelled, { name:'AbortError' });
  const ready = await surviving;
  assert.equal(ready.cxxRtti.byFunction.get(textVa)?.primaryOwner, 'Widget');
  const readCount = reads.length;
  assert.strictEqual((await service.prepareGoal(goal)).cxxRtti, ready.cxxRtti);
  assert.equal(reads.length, readCount);
});

test('short metadata reads mark bounded owner evidence as partial without dropping recovered owners', async () => {
  const { service, app } = fixture();
  // The synthetic region claims twice the bytes left in the source.
  app.store.get('regions')[2].size = 0x200n;
  const result = await service.prepareGoal(goal);
  assert.equal(result.cxxRtti.byFunction.get(textVa)?.primaryOwner, 'Widget');
  assert.equal(result.completeness.complete, false);
  assert.ok(result.completeness.reasons.includes('cxx-rtti-budget-limited'));
});

test('an already published complete serialized owner index avoids any binary read', async () => {
  const { service, app, reads } = fixture();
  const warmed = { byFunction:{ [textVa]:{ primaryOwner:'Widget' } }, completeness:'complete' };
  app.autoReport = { report:{ wasmAnalysis:{ cxxRtti:warmed } } };
  assert.strictEqual((await service.prepareGoal(goal)).cxxRtti, warmed);
  assert.deepEqual(reads, []);
});


test('pin identity distinguishes same text preset and free-form compiled goals', () => {
  const phrase = 'where cooldown is checked';
  const fixed = compileGoal(phrase, { presetId:'cooldown' }).goal;
  const free = compileGoal(phrase).goal;
  assert.equal(fixed.id, free.id);
  assert.equal(fixed.text, free.text);
  assert.notEqual(compiledPinGoalDigest(fixed), compiledPinGoalDigest(free));
  assert.equal(compiledPinGoalDigest(fixed), compiledPinGoalDigest(compileGoal(phrase, { presetId:'cooldown' }).goal));
  assert.notEqual(compiledPinGoalDigest({strong:[/one/i]}), compiledPinGoalDigest({strong:[/two/i]}));
});


test('arm64_32 recovers RTTI owners using four-byte pointer slots', async () => {
  const { service } = fixture('arm64_32');
  const context = await service.prepareGoal(goal);
  for (const addr of [0x10000n, 0x10004n, 0x10008n])
    assert.equal(context.cxxRtti?.byFunction?.get(addr)?.primaryOwner, 'Widget');
});


