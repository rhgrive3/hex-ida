import { getFallbackCount } from '../js/core/wasm-telemetry.js';
import { parseGoal } from '../js/goals.js';
import { searchInvestigationStrings } from '../js/analysis/investigation-string-search.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { InvestigationService, compiledPinGoalDigest, __investigationInternalsForTests } from '../js/analysis/investigation-service.js';
import { compileGoal } from '../js/goalc.js';
import { mergeProgramScans, ProgramIndex } from '../js/program.js';
import { investigationNoticeCoverage } from '../js/ui/panels/investigation.js';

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
  // REG-STATE-KEY-COLD-READ: this image has no data or bss section.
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

test('canonical continuation is available only while its cursor can advance', async () => {
  for (const mode of ['partial', 'malformed', 'paused', 'mixed']) {
    const { app } = fixture();
    const get = app.store.get.bind(app.store);
    const regions = (mode === 'mixed' ? ['R', 'S'] : ['R']).map(id => ({ id, size:128n, vmAddr:0x4000n, section:'.rodata' }));
    app.store.get = key => key === 'regions' ? regions : get(key);
    let reads = 0;
    app.backend.strings = async ({ regionId, maxBytes }) => {
      reads++;
      if (mode === 'partial') return { results:[], complete:false };
      if (mode === 'malformed' || (mode === 'mixed' && regionId === 'R')) return { results:null };
      return { results:[], complete:maxBytes >= 128, scannedBytes:maxBytes };
    };
    const service = new InvestigationService(app);
    const rows = await service.collectStrings({ budget:{ strings:{ inputBytes:mode === 'paused' ? 64 : 128 } } });
    const canResume = mode === 'paused' || mode === 'mixed';
    assert.equal(rows.canContinue, canResume, mode);
    assert.equal(reads, 1, mode);
    assert.strictEqual(await service.continueStrings(), rows);
    assert.equal(rows.canContinue, false, mode);
    assert.equal(rows.truncationReason, mode === 'paused' ? null : mode === 'partial' ? 'backend-partial' : 'backend-malformed', mode);
    assert.equal(reads, canResume ? 2 : 1, mode);
  }
});

test('supplemental query preserves exhausted continuation and rejects a switched file', { timeout:3000 }, async () => {
  const { app, service:stubbed, switchSlice } = fixture();
  const service = new InvestigationService(app);
  service.buildProgram = stubbed.buildProgram;
  const get = app.store.get.bind(app.store);
  const makeInput = (offset, address, label, complete) => {
    const bytes = new Uint8Array(128);
    bytes.set(Buffer.from(label), 16);
    return { file:new Blob([bytes]), bytes, label, complete,
      region:{ id:String(address), fileOffset:offset, vmAddr:address, size:128n, section:'.rodata' } };
  };
  const a = makeInput(0x200n, 0x4000n, 'spectral envelope first', false);
  const b = makeInput(0x300n, 0x9000n, 'spectral envelope second', true);
  let input = a;
  const allRegions = new Map([[a,[a.region]],[b,[b.region]]]);
  app.store.get = key => key === 'regions' ? allRegions.get(input) : get(key);
  app.backend.file = a.file;
  app.backend.strings = async () => ({
    results:input.complete ? [{ addr:input.region.vmAddr + 16n, offset:16, text:input.label }] : [],
    complete:input.complete, scannedBytes:128,
  });
  let hold = null;
  let supplementalReads = 0;
  app.backend.readAt = async (address, length) => {
    const selected = input;
    const offset = Number(address - selected.region.vmAddr);
    const response = { bytes:selected.bytes.slice(offset, offset + length), fileOffset:selected.region.fileOffset + BigInt(offset) };
    supplementalReads++;
    if (hold) { hold.enter(); await hold.release; }
    return response;
  };
  const compiled = compileGoal('"spectral envelope"');
  assert.equal(compiled.userPhrase, true);
  const goal = { ...compiled.goal, query:compiled };
  const options = { includeCxxRtti:false };
  const canonical = await service.collectStrings();
  assert.equal(canonical.canContinue, false);
  assert.equal(canonical.truncationReason, 'backend-partial');
  const first = await service.prepareGoal(goal, options);
  assert.notStrictEqual(first.strings, canonical);
  assert.equal(first.strings.canContinue, false);
  assert.equal(first.strings.complete, false);
  assert.ok(first.strings.some(row => row.addr === a.region.vmAddr + 16n && row.text === a.label));
  assert.ok(first.strings.queryCoverage.matches > 0);
  assert.equal(canonical.length, 0);
  assert.equal(supplementalReads, 1);

  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  hold = { enter, release:new Promise(resolve => { release = resolve; }) };
  const pending = service.prepareGoal(goal, options);
  const stale = assert.rejects(pending, { code:'ANALYSIS_SNAPSHOT_STALE' });
  await entered;
  input = b;
  app.backend.file = b.file;
  app.stringIndex = null;
  release();
  hold = null;
  await stale;
  app.backend.gen++;
  switchSlice();

  const restarted = await service.continueStrings();
  assert.notStrictEqual(restarted, canonical);
  assert.equal(restarted.epochReset, true);
  assert.equal(restarted.canContinue, false);
  assert.equal(restarted.complete, true);
  const second = await service.prepareGoal(goal, options);
  assert.strictEqual(second.strings, restarted);
  assert.deepEqual(second.strings.map(row => row.text), [b.label]);
  assert.equal(supplementalReads, 2);
});

// Query-local recovery must not alter canonical scan coverage.
const literalGoal = parseGoal('"spectral envelope"');
const region = (vmAddr, fileOffset, size, section) => ({ vmAddr, fileOffset, size, section });
const queryStringFixture = (spec = []) => {
  const map = region(0x400000n, 0x21000n, 196608, '.rodata');
  const data = new Uint8Array(map.size);
  for (const [offset, value] of spec) data.set(typeof value === 'string' ? Buffer.from(value) : value, offset);
  const read = async (addr, length) => {
    const offset = addr - map.vmAddr;
    return { fileOffset:map.fileOffset + offset, bytes:data.slice(Number(offset), Number(offset) + length) };
  };
  return { map, read };
};
const run = (ctx, rows = Object.assign([], { complete:false, truncationReason:'result-limit' })) =>
  searchInvestigationStrings({ goal:literalGoal, rows, regions:[ctx.map], read:ctx.read, checkCurrent() {} });

test('looks beyond the canonical prefix and preserves the exact address of a literal spanning two windows', async () => {
  const str = 'spectral envelope generated';
  const ctx = queryStringFixture([[65528, str], [140001, Buffer.from('spectral envelope configured', 'utf16le')]]);
  const rows = Object.assign([{ addr:0x400000n, text:'unrelated row' }], { complete:false, cursor:{ regionIndex:0, byteOffset:22 } });
  Object.defineProperty(rows, 'budgetProfile', { value:{resultLimit:1}, enumerable:false });
  const out = await run(ctx, rows);
  assert.deepEqual(out.filter(row => row.text.startsWith('spectral')).map(row => [row.addr, row.text]), [
    [ctx.map.vmAddr + 65528n, str], [ctx.map.vmAddr + 140001n, 'spectral envelope configured'],
  ]);
  assert.equal(rows.length, 1);
  assert.equal(out.cursor, rows.cursor);
  assert.equal(out.budgetProfile, rows.budgetProfile);
  assert.equal(out.complete, false);
  assert.equal(out.queryCoverage.matches, 2);
});

test('keeps distinct matches despite repeats and does not modify canonical coverage', async () => {
  const repeats = Array.from({length:40}, (_, k) => [k * 1000, 'spectral envelope']);
  const ctx = queryStringFixture([...repeats, [150000, 'apply spectral envelope coefficients']]);
  const rows = Object.assign([{ addr:ctx.map.vmAddr, text:'spectral envelope' }], { complete:false, canContinue:false });
  const out = await run(ctx, rows);
  assert.equal(out.filter(row => row.text === 'spectral envelope').length, 5);
  assert.equal(out.filter(row => row.addr === ctx.map.vmAddr).length, 1);
  assert.ok(out.some(row => row.addr === ctx.map.vmAddr + 150000n));
  assert.equal(out.complete, false);
  assert.equal(out.canContinue, false);
});

test('reconciles canonical rows appended while a query read is pending', async () => {
  const text = 'spectral envelope';
  const ctx = queryStringFixture([[75, text], [1000, text]]);
  const rows = Object.assign([], { complete:false });
  let release;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const pending = run({ ...ctx, read:async (addr, length) => {
    started();
    await blocked;
    return ctx.read(addr, length);
  } }, rows);
  await waiting;
  rows.push({ addr:ctx.map.vmAddr + 75n, text });
  rows.push({ addr:ctx.map.vmAddr + 75n, text:'different text' });
  release();
  const out = await pending;
  assert.equal(out.filter(row => row.addr === ctx.map.vmAddr + 75n && row.text === text).length, 1);
  assert.ok(out.some(row => row.addr === ctx.map.vmAddr + 75n && row.text === 'different text'));
  assert.ok(out.some(row => row.addr === ctx.map.vmAddr + 1000n && row.text === text));
  assert.equal(out.queryCoverage.matches, 1);
  assert.equal(rows.length, 2);
});

test('retention caps use the final canonical snapshot even across pending reads', async () => {
  const text = 'spectral envelope';
  const offsets = [75, 1000, 2000, 3000, 70000, 140000, 150000, 160000, 170000, 180000];
  const ctx = queryStringFixture(offsets.map(offset => [offset, text]));
  for (const count of [4, 6]) {
    const canonical = offsets.slice(0, count).map(offset => ({ addr:ctx.map.vmAddr + BigInt(offset), text }));
    const baseline = await run(ctx, Object.assign([...canonical], { complete:false }));
    const rows = Object.assign([], { complete:false });
    let release, started;
    const waiting = new Promise(resolve => { started = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    const pending = run({ ...ctx, read:async (addr, length) => {
      if (addr > ctx.map.vmAddr) { started(); await blocked; }
      return ctx.read(addr, length);
    } }, rows);
    await waiting;
    rows.push(...canonical);
    release();
    const out = await pending;
    assert.deepEqual(out.map(row => [row.addr, row.text]), baseline.map(row => [row.addr, row.text]));
    assert.equal(out.queryCoverage.matches, 4);
    assert.equal(out.queryCoverage.hitsCapped, offsets.length - count > 4);
  }
});

test('rank yields over one canonical publication snapshot', async () => {
  const text = 'spectral envelope';
  const ctx = queryStringFixture([75, 1000, 2000, 3000, 70000, 140000, 150000].map(offset => [offset, text]));
  const before = [75, 1000, 2000, 3000].map(offset => ({ addr:ctx.map.vmAddr + BigInt(offset), text }));
  const snapshotRows = () => {
    const rows = Object.assign([...before], { complete:false, truncationReason:'input-budget' });
    Object.defineProperty(rows, 'cursor', { value:{ regionIndex:0, byteOffset:3200 }, writable:true });
    return rows;
  };
  const search = (rows, yieldTask, checkCurrent = () => {}) => searchInvestigationStrings({
    goal:literalGoal, rows, regions:[ctx.map], read:ctx.read, checkCurrent, yieldTask,
  });
  const baseline = await search(snapshotRows(), async () => {});
  const rows = snapshotRows();
  let yields = 0;
  const out = await search(rows, async () => {
    if (++yields !== 1) return;
    rows.push({ addr:ctx.map.vmAddr + 70000n, text });
    rows.push({ addr:ctx.map.vmAddr + 175000n, text:'late canonical only' });
    rows.complete = true;
    rows.truncationReason = null;
    rows.cursor = { regionIndex:1, byteOffset:0 };
  });
  assert.ok(yields >= 2);
  assert.deepEqual(out.map(row => [row.addr, row.text]), baseline.map(row => [row.addr, row.text]));
  assert.deepEqual(out.queryCoverage, baseline.queryCoverage);
  assert.equal(out.complete, false);
  assert.equal(out.truncationReason, 'input-budget');
  assert.deepEqual(out.cursor, { regionIndex:0, byteOffset:3200 });
  assert.equal(Object.getOwnPropertyDescriptor(out, 'cursor').enumerable, false);
  assert.equal(rows.complete, true);
  assert.equal(rows.length, 6);

  const controller = new AbortController();
  let cancelYields = 0;
  await assert.rejects(search(snapshotRows(), async () => {
    cancelYields++;
    controller.abort();
  }, () => controller.signal.throwIfAborted()), { name:'AbortError' });
  assert.equal(cancelYields, 1);

  // Each scheduled task must separate actual ranking work, not just run
  // after all windows have already been decoded and matched.
  const stepped = queryStringFixture([75, 70000, 140000].map(offset => [offset, text]));
  let matched = 0;
  const checkpoints = [];
  const countedGoal = {
    ...literalGoal,
    get persistenceDirection() {
      matched++;
      return 'output';
    },
  };
  await searchInvestigationStrings({
    goal:countedGoal,
    rows:[],
    regions:[stepped.map],
    read:stepped.read,
    checkCurrent:() => {},
    yieldTask:async () => { checkpoints.push(matched); },
  });
  assert.equal(checkpoints.length, 2);
  assert.ok(0 < checkpoints[0] && checkpoints[0] < checkpoints[1] && checkpoints[1] < matched);
});

test('never trusts bytes read from a different mapping, and skips complete indexes and zero-fill', async () => {
  const ctx = queryStringFixture([[75, 'spectral envelope']]);
  const wrong = async (addr, length) => ({ ...await ctx.read(addr, length), fileOffset:0n });
  assert.equal((await run({...ctx, read:wrong})).length, 0);
  const rows = Object.assign([], { complete:true });
  assert.equal(await run({...ctx, read:() => assert.fail('must not read')}, rows), rows);
  assert.equal((await run({...ctx, map:{...ctx.map, zerofill:true}, read:() => assert.fail('must not read')})).length, 0);
});

test('checks cancellation / changed snapshot after IO, before publishing any result', async () => {
  const ctx = queryStringFixture([[75, 'spectral envelope']]);
  let reads = 0;
  const changed = new Error('snapshot changed');
  await assert.rejects(searchInvestigationStrings({
    goal:literalGoal, rows:[], regions:[ctx.map],
    read:async (...args) => { reads++; return ctx.read(...args); },
    checkCurrent() { if (reads) throw changed; },
  }), error => error === changed);
  assert.equal(reads, 1);
});

test('byte budget reports an incomplete query scan rather than absence', async () => {
  const size = 120 * 1024 * 1024;
  const map = region(0x10000n, 0x400n, size, '.rodata');
  let bytesRead = 0;
  const out = await run({map, read: async (address, length) => {
    bytesRead += length;
    return {fileOffset:map.fileOffset + address - map.vmAddr, bytes:new Uint8Array(length)};
  }});
  assert.ok(bytesRead <= 4 * 1024 * 1024);
  assert.ok(bytesRead > 0);
  assert.equal(out.queryCoverage.budgetReached, true);
  assert.equal(out.complete, false);
});

test('an input-limited canonical prefix can leave more than an entire query budget before the first unread byte', async () => {
  const prefix = 6 * 1024 * 1024;
  const map = region(0x10000n, 0x400n, prefix + 64 * 1024, '.rodata');
  const coverage = new Map([[map, BigInt(prefix)]]);
  const literal = 'spectral envelope';
  const out = await searchInvestigationStrings({ goal:literalGoal, rows:[], regions:[map], covered:coverage, checkCurrent() {},
    read:async (addr, length) => {
      const from = addr - map.vmAddr;
      assert.ok(from >= BigInt(prefix - 4096));
      const bytes = new Uint8Array(length);
      bytes.set(Buffer.from(literal), Number(BigInt(prefix + 12) - from));
      return { fileOffset:map.fileOffset + from, bytes };
    },
  });
  assert.ok(out.some(row => row.addr === map.vmAddr + BigInt(prefix + 12)));
});

test('resumed string search recovers strings straddling the initial coverage boundary', async () => {
  const map = region(0x10000n, 0x400n, 128, '.rodata');
  const literal = 'calibration receipt';
  const buf = new Uint8Array(128);
  buf.set(Buffer.from(literal), 35);
  const coverage = new Map([[map, 40n]]);
  const rows = [
    { addr: map.vmAddr + 35n, text: 'calib', byteLength: 5, region: map },
    { addr: map.vmAddr + 35n, text: 'alt-encoding', byteLength: 12, region: map },
  ];
  const out = await searchInvestigationStrings({
    goal: compileGoal('"calibration receipt"').goal,
    rows,
    regions: [map],
    covered: coverage,
    checkCurrent() {},
    read: async (addr, length) => {
      const from = Number(addr - map.vmAddr);
      return { fileOffset: map.fileOffset + BigInt(from), bytes: buf.slice(from, from + length) };
    },
  });
  assert.equal(rows.length, 2, 'shared rows array must not be mutated');
  assert.ok(out.some(row => row.addr === map.vmAddr + 35n && row.text === literal));
  assert.ok(!out.some(row => row.addr === map.vmAddr + 35n && row.text === 'calib'));
  assert.ok(out.some(row => row.addr === map.vmAddr + 35n && row.text === 'alt-encoding'));
});

test('resumed string search only replaces clipped prefix in the same mapped region', async () => {
  const regionA = region(0x10000n, 0x400n, 128, '.rodata');
  const regionB = region(0x10000n, 0x800n, 128, '.rodata');
  const literal = 'calibration receipt';
  const bufA = new Uint8Array(128);
  bufA.set(Buffer.from(literal), 35);
  const bufB = new Uint8Array(128);
  bufB.set(Buffer.from('calib\0'), 35);
  const coverage = new Map([[regionA, 40n], [regionB, 128n]]);
  const rows = [
    { addr: regionA.vmAddr + 35n, text: 'calib', byteLength: 5, region: regionA },
    { addr: regionB.vmAddr + 35n, text: 'calib', byteLength: 5, region: regionB },
  ];
  const out = await searchInvestigationStrings({
    goal: compileGoal('"calibration receipt"').goal,
    rows,
    regions: [regionA, regionB],
    covered: coverage,
    checkCurrent() {},
    read: async (addr, length) => {
      const from = Number(addr - regionA.vmAddr);
      return { fileOffset: regionA.fileOffset + BigInt(from), bytes: bufA.slice(from, from + length) };
    },
  });
  assert.ok(out.some(row => row.region === regionA && row.addr === regionA.vmAddr + 35n && row.text === literal));
  assert.ok(!out.some(row => row.region === regionA && row.text === 'calib'));
  assert.ok(out.some(row => row.region === regionB && row.addr === regionB.vmAddr + 35n && row.text === 'calib'));
});

test('transient read failure retries resumed window with overlap and persistent failure surfaces uncovered interval', async () => {
  const map = region(0x10000n, 0x400n, 128, '.rodata');
  const literal = 'calibration receipt';
  const buf = new Uint8Array(128);
  buf.set(Buffer.from(literal), 35);
  const coverage = new Map([[map, 40n]]);
  let attempts = 0;
  const recovered = await searchInvestigationStrings({
    goal: compileGoal('"calibration receipt"').goal,
    rows: [],
    regions: [map],
    covered: coverage,
    checkCurrent() {},
    read: async (addr, length) => {
      attempts++;
      if (attempts === 1) throw new Error('transient read error');
      const from = Number(addr - map.vmAddr);
      return { fileOffset: map.fileOffset + BigInt(from), bytes: buf.slice(from, from + length) };
    },
  });
  assert.equal(attempts, 2);
  assert.ok(recovered.some(row => row.addr === map.vmAddr + 35n && row.text === literal));
  assert.equal(recovered.queryCoverage.readFailures, 1);
  assert.equal(recovered.queryCoverage.uncoveredIntervals.length, 0);

  let persistentAttempts = 0;
  const failed = await searchInvestigationStrings({
    goal: compileGoal('"calibration receipt"').goal,
    rows: [],
    regions: [map],
    covered: new Map([[map, 40n]]),
    checkCurrent() {},
    read: async () => {
      persistentAttempts++;
      throw new Error('persistent read error');
    },
  });
  assert.equal(persistentAttempts, 2);
  assert.equal(failed.queryCoverage.readFailures, 2);
  assert.equal(failed.queryCoverage.uncoveredIntervals.length, 1);
  assert.equal(failed.queryCoverage.uncoveredIntervals[0].begin, 0n);
  assert.equal(failed.queryCoverage.uncoveredIntervals[0].vmAddr, map.vmAddr);
  assert.equal(failed.queryCoverage.uncoveredIntervals[0].end, 128n);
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


test('cold RTTI recovery reads metadata despite a resident image and preserves that image', async () => {
  const { app, service, reads } = fixture();
  const resident = { bytes:new Uint8Array(8), sections:[], imageBase:app.imageBase };
  app.image = resident;
  const { buildWasmAnalysisInputs } = await import('../js/analysis/wasm-input-builder.js');
  const input = await buildWasmAnalysisInputs(app, { rttiOnly:true });
  assert.strictEqual(input.image, resident);
  assert.ok(input.dataSections?.length);
  const result = await service.prepareGoal(goal);
  assert.equal(result.cxxRtti?.byFunction?.get(textVa)?.primaryOwner, 'Widget');
  assert.ok(reads.length && reads.every(([start]) => start >= SECTION_OFFSET));
});

test('attempted RTTI recovery without scan input reports incomplete evidence', async () => {
  const { app, service } = fixture();
  app.store.get('regions').splice(1);
  app.image = { bytes:new Uint8Array(8), sections:[] };
  const result = await service.prepareGoal(goal);
  assert.equal(result.completeness.complete, false);
  assert.ok(result.completeness.reasons.includes('cxx-rtti-unavailable'));
});

test('supplemental permanent I/O gaps are distinct from input caps and recovered retries', async () => {
  const map = region(0x400000n, 0x21000n, 4 * 1024 * 1024 + 65536, '.rodata');
  let attempts = 0;
  const rows = Object.assign([], { complete:false, truncationReason:'input-budget' });
  const out = await searchInvestigationStrings({
    goal:literalGoal, rows, regions:[map], checkCurrent() {},
    covered:new Map([[map, 3010n]]),
    read:async () => { attempts++; throw new Error('read failure'); },
  });
  const gaps = out.queryCoverage.uncoveredIntervals;
  assert.ok(attempts > 2);
  assert.equal(gaps[0].begin, 958n);
  assert.equal(gaps[0].fileOffset, map.fileOffset + 958n);
  assert.equal(gaps.at(-1).end < BigInt(map.size), true);
  assert.equal(out.queryCoverage.budgetReached, true);
  const { completenessFor } = __investigationInternalsForTests;
  const program = { graphCompleteness:{ complete:true } };
  assert.deepEqual(completenessFor({ strings:out, program, goal:literalGoal }).reasons,
    ['input-budget', 'strings-read-failed']);
  assert.deepEqual(completenessFor({ strings:rows, program, goal:literalGoal }).reasons,
    ['input-budget']);
});

test('file-backed cache compacts unique sparse backing ranges but keeps dense buffers', () => {
  const { compactFileBackedProjection } = __investigationInternalsForTests;
  const image = new Uint8Array(32 * 1024 * 1024);
  image[16] = 19;
  image[1024] = 37;
  const codeBytes = image.subarray(16, 80);
  const data = image.subarray(1024, 1088);
  const overlap = image.subarray(1040, 1088);
  const built = { architecture:'arm64', codeBytes, textVa:16n,
    dataSections:[{name:'data', va:1024n, bytes:data},
      {name:'alias', va:1040n, bytes:overlap}] };
  const full = compactFileBackedProjection(built, true);
  assert.equal(full.codeBytes.buffer.byteLength, 64);
  assert.equal(full.dataSections[0].bytes.buffer.byteLength, 64);
  assert.strictEqual(full.dataSections[0].bytes.buffer, full.dataSections[1].bytes.buffer);
  assert.equal(full.dataSections[1].bytes.byteOffset, 16);
  assert.equal(full.codeBytes[0], 19);
  assert.equal(full.dataSections[0].bytes[0], 37);
  const codeOnly = compactFileBackedProjection(built, false);
  assert.equal(codeOnly.dataSections, null);
  assert.equal(codeOnly.codeBytes.buffer.byteLength, 64);
  const dense = new Uint8Array(64);
  assert.strictEqual(compactFileBackedProjection({codeBytes:dense}, false).codeBytes, dense);
});


test('canonical completion during failed supplemental reads removes stale I/O gaps', async () => {
  const map = region(0x4000n, 0x200n, 128n, '.rodata');
  const { completenessFor } = __investigationInternalsForTests;
  const program = { graphCompleteness:{ complete:false } };
  for (const finishCanonical of [false, true]) {
    const rows = Object.assign([], { complete:false, truncationReason:'input-budget' });
    let reads = 0;
    const out = await searchInvestigationStrings({
      goal:literalGoal, rows, regions:[map], checkCurrent() {},
      read:async () => {
        if (++reads === 2 && finishCanonical) {
          rows.push({ addr:map.vmAddr + 16n, text:'spectral envelope' });
          rows.complete = true;
          rows.truncationReason = null;
        }
        throw new Error('supplemental read failed');
      },
    });
    assert.equal(reads, 2);
    assert.equal(out.queryCoverage.readFailures, 2, 'retain supplemental diagnostics');
    assert.equal(out.queryCoverage.uncoveredIntervals.length, finishCanonical ? 0 : 1);
    assert.equal(out.complete, finishCanonical);
    assert.deepEqual(completenessFor({ strings:out, program, goal:literalGoal }).reasons,
      finishCanonical ? ['program-partial'] : ['input-budget', 'strings-read-failed', 'program-partial']);
    assert.equal(out.length, finishCanonical ? 1 : 0);
    assert.equal(Object.hasOwn(rows, 'queryCoverage'), false);
  }
});


test('disabling RTTI recovery preserves published owners without reading cold metadata', async () => {
  const { service, app, reads } = fixture();
  const options = { includeCxxRtti:false };
  assert.equal((await service.prepareGoal(goal, options)).cxxRtti, null);
  assert.deepEqual(reads, []);
  const saved = { byFunction:{ [textVa]:{ primaryOwner:'Widget' } }, completeness:'complete' };
  app.autoReport = { report:{ wasmAnalysis:{ cxxRtti:saved } } };
  assert.strictEqual((await service.prepareGoal(goal, options)).cxxRtti, saved);
  const live = { byFunction:new Map([[textVa, { primaryOwner:'LiveWidget' }]]) };
  app.v6Workbench = { getCxxRtti:() => live };
  assert.strictEqual((await service.prepareGoal(goal, options)).cxxRtti, live);
  assert.deepEqual(reads, []);
});


test('compiled pin goal digest orders non-ASCII keys by UTF-16 code units', () => {
  const first = { '\u{10000}': 1, '\uE000': 2, z: 3, A: 4, a: 5 };
  const second = { a: 5, A: 4, z: 3, '\uE000': 2, '\u{10000}': 1 };
  const expected = JSON.stringify({ A: 4, a: 5, z: 3, '\u{10000}': 1, '\uE000': 2 });
  assert.equal(compiledPinGoalDigest(first), expected);
  assert.equal(compiledPinGoalDigest(second), expected);
});


test('supplemental window read errors record telemetry while aborts propagate without fallback', async () => {
  const reason='investigation-string-search:read-window';
  const base=getFallbackCount(reason);
  const args={goal:{},rows:[],regions:[{vmAddr:0x1000n,fileOffset:0n,size:16n}],checkCurrent(){},yieldTask:async()=>{}};
  const result=await searchInvestigationStrings({...args,read:async()=>{throw new Error('read failed');}});
  assert.equal(result.queryCoverage.readFailures,2);
  assert.equal(getFallbackCount(reason),base+2);
  const abort=Object.assign(new Error('cancelled'),{name:'AbortError'});
  await assert.rejects(searchInvestigationStrings({...args,read:async()=>{throw abort;}}),error=>error===abort);
  assert.equal(getFallbackCount(reason),base+2);
});

test('15/15 completed strings cannot conceal a real independent regional program cap', () => {
  const { completenessFor } = __investigationInternalsForTests;
  const strings = Object.assign([], { complete:true, scannedRegions:15, totalRegions:15, scannedBytes:868 });
  const section = { id:'text', vmAddr:0x2000n, size:4n };
  for (const capped of [false, true]) {
    for (const staleDiscovery of [false, true]) {
      const scan = { regionId:section.id, vmAddr:section.vmAddr, words:1,
        kinds:Uint8Array.of(0), kindsCovered:1,
        completeness: { complete:!capped, reasons:capped ? ['result-limit'] : [] } };
      const merged = mergeProgramScans([scan], { regions:[section],
        reasons:staleDiscovery ? ['function-discovery-incomplete'] : [] });
      const program = new ProgramIndex(merged, null, section);
      const completeness = completenessFor({ strings, program, goal:{ id:'overview' } });
      assert.equal(completeness.complete, !capped && !staleDiscovery);
      const visible = investigationNoticeCoverage({ context:{ strings }, completeness, ranked:{ candidates:[] } },
        { discoveryDone:true });
      assert.deepEqual(visible, capped ? [{ lane:'program', reasons:['text:result-limit'] }] : []);
      if (capped && staleDiscovery) {
        assert.equal(program.queryIncompleteReason, 'function-discovery-incomplete');
        assert.deepEqual(completeness.reasons, ['function-discovery-incomplete', 'text:result-limit']);
      }
    }
  }
});

test('missing required shapes/metadata and supplemental I/O gaps stay distinct', () => {
  const { completenessFor } = __investigationInternalsForTests;
  const strings = Object.assign([], { complete:true });
  const base = { strings, program:{}, shapes:null, metadata:null };
  assert.equal(completenessFor({ ...base, goal:{ id:'overview' } }).complete, true);
  assert.deepEqual(completenessFor({ ...base, goal:{ id:'hp' } }).lanes,
    [{ lane:'shapes', reasons:['shapes-unavailable'] }, { lane:'metadata', reasons:['metadata-unavailable'] }]);
  assert.deepEqual(completenessFor({ ...base, strings:Object.assign([], {
    complete:true, queryCoverage:{ uncoveredIntervals:[{ begin:0n, end:4n }] },
  }), goal:{ id:'overview' } }).lanes,
    [{ lane:'string-reads', reasons:['strings-read-failed'] }]);
});

test('REG-OVERVIEW-STRING-WINDOW: explicit whole-file requests drain the shared scan, respecting caller budgets', async () => {
  const { service } = fixture();
  const requests = [];
  service.collectStrings = async options => {
    requests.push(options);
    return Object.assign([], { complete:true });
  };
  const signal = new AbortController().signal;
  const overview = { id:'overview', expects:{} };
  const options = { signal, completeScan:true, includeCxxRtti:false };
  await service.prepareGoal(overview, options);
  await service.prepareGoal(overview, { ...options, budget:{ strings:{ inputBytes:128 } } });
  await service.prepareGoal(overview, { ...options, completeScan:false });
  assert.deepEqual(requests.map(r => r.completeScan), [true, false, false]);
  // #10227: with no explicit policy only a small overview drains the scan.
  await service.prepareGoal(overview, { signal, includeCxxRtti:false });
  assert.equal(requests[3].completeScan, true);
  assert.ok(requests.every(r => r.signal === signal));
});

test('REG-QUESTION-START: a phrase binds the fields published during discovery, never a replacement during snapshot', async () => {
  const { app, service } = fixture();
  app.fields = { generation:1 };
  const current = { generation:2 };
  service.buildProgram = async () => {
    app.fields = current;
    return app.program;
  };
  const prepared = await service.prepareGoal(goal);
  assert.equal(prepared.fields, current);
  assert.equal(prepared.metadata.fields, current);
  app.analysisQueries.snapshot = async () => {
    app.fields = { generation:3 };
    return { snapshotId:'late-fields' };
  };
  await assert.rejects(service.prepareGoal(goal), { code:'ANALYSIS_SNAPSHOT_STALE' });
});

test('REG-QUESTION-START: evidence reads can run while the class table is still loading', async () => {
  const { app, service } = fixture();
  const rows = Object.assign([{ addr:nameVa, text:'6Widget', byteLength:7,
    region:{ section:'__const', vmAddr:nameVa } }], { complete:true });
  service.collectStrings = async () => rows;
  Object.assign(app.program, { refFrom:BigUint64Array.of(textVa), refTo:BigUint64Array.of(nameVa + 1n), refKind:Uint8Array.of(0) });
  let release, started;
  const hold = new Promise(resolve => { release = resolve; });
  const reading = new Promise(resolve => { started = resolve; });
  const slice = app.backend.file.slice;
  app.backend.file.slice = (start, end) => ({ arrayBuffer:async () => {
    started();
    await hold;
    return slice(start, end).arrayBuffer();
  } });
  let reads = 0;
  app.backend.readAt = async () => {
    reads++;
    return { bytes:new TextEncoder().encode('6Widget') };
  };
  const result = service.prepareGoal(goal);
  await reading;
  const overlapped = reads;
  release();
  const prepared = await result;
  assert.equal(prepared.cxxRtti.byFunction.get(textVa)?.primaryOwner, 'Widget');
  assert.ok(overlapped > 0);
});

test('REG-QUESTION-OWNERS: after discovery the class table and graph can load together', async () => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const { investigationServiceFor } = await import('../js/analysis/investigation-service.js');
  const { app, reads } = fixture();
  installSharedAppArtifacts(app);
  const service = investigationServiceFor(app);
  service.collectStrings = async () => Object.assign([], { complete:true });
  let bound = false;
  app.ensureFunctions = async () => {
    app.symbols.gen++;
    app.symbols.functionStartsComplete = true;
  };
  app.recoverRangeAppleMetadata = async () => {
    await Promise.resolve();
    assert.equal(reads.length, 0);
    bound = true;
  };
  let overlap = false;
  app.backend.scanProgram = async regionId => {
    assert.ok(bound);
    await new Promise(resolve => setImmediate(resolve));
    overlap = reads.length > 0;
    return { regionId, callCount:0, refCount:0 };
  };
  const prepared = await service.prepareGoal(goal, { autoWasm:false });
  assert.equal(prepared.cxxRtti.byFunction.get(textVa)?.primaryOwner, 'Widget');
  assert.equal(prepared.binding.symbolsGen, app.symbols.gen);
  assert.equal(overlap, true);
});

test('REG-QUESTION-OWNERS: a failed binding observer cannot break a late graph consumer', async () => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const { app } = fixture();
  installSharedAppArtifacts(app);
  let bindings = 0, scans = 0;
  app.symbols.functionStartsComplete = true;
  const graph = onProgramBound => app.ensureProgram({ autoWasm:false, onProgramBound });
  let late;
  app.backend.scanProgram = async regionId => {
    scans++;
    late = graph(() => { bindings++; });
    return { regionId, callCount:0, refCount:0 };
  };
  const [first, second, third] = await Promise.all([
    graph(() => { throw new Error('broken observer'); }),
    graph(async () => { throw new Error('rejected observer'); }),
    graph(() => { bindings++; }),
  ]);
  assert.equal(first, third);
  assert.equal(second, third);
  assert.ok(third);
  assert.equal(await late, third);
  assert.equal(scans, 1);
  assert.equal(bindings, 2);
});

test('REG-QUESTION-OWNERS: a graph retry cannot adopt the first generation of owners', async () => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const { investigationServiceFor } = await import('../js/analysis/investigation-service.js');
  const { app, reads } = fixture();
  installSharedAppArtifacts(app);
  const service = investigationServiceFor(app);
  service.collectStrings = async () => Object.assign([], { complete:true });
  app.symbols.functionStartsComplete = true;
  let attempts = 0;
  app.backend.scanProgram = async regionId => {
    await new Promise(resolve => setImmediate(resolve));
    if (++attempts === 1) {
      assert.ok(reads.length);
      app.symbols.gen++;
    }
    return { regionId, callCount:0, refCount:0 };
  };
  const prepared = await service.prepareGoal(goal, { autoWasm:false });
  assert.equal(attempts, 2);
  assert.equal(prepared.cxxEvidence.inputs.symbolsGen, app.symbols.gen);
  assert.equal(prepared.cxxRtti.byFunction.get(textVa)?.primaryOwner, 'Widget');
});
