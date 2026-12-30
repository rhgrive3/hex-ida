/**
 * What the automatic overview worked out about a program serves the questions
 * that follow it. Counts passes over the program, never time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';
import { sharedEvidenceStrings } from '../js/analysis/evidence-strings.js';
import { queryIndices, stringsByFunction } from '../js/analysis/auto-query.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { compileGoal } from '../js/goalc.js';
import { ProgramIndex } from '../js/program.js';
import { SymbolIndex } from '../js/symbols.js';
import { FILLER, Program, helper, op } from './helpers/state-key-program.mjs';

const SORT = 'auto_structure.28';

function game() {
  const p = helper(new Program());
  p.saver('save', [...FILLER, ['medal', 0x180]]).bump('earn', 0x180).bump('other', 0x100);
  p.fn('shop', p.literalKey('medal_total'), op.bl('earn'), op.ret).fn('end', op.ret);
  const built = p.build(), size = BigInt(built.codeBytes.length);
  const regions = built.regions.map(r => r.exec ? { ...r, size } : r);
  const symbols = new SymbolIndex({ funcs:built.symbols.funcs, functionStartsComplete:true });
  symbols.setFunctionRegions(regions);
  const at = name => built.at.get(name), text = built.strings.find(s => s.text === 'medal_total');
  const site = at('shop') + 8n;
  const program = new ProgramIndex({ regions, __hexAutoWasm:true, words:built.codeBytes.length / 4,
    callFrom:BigUint64Array.of(site), callTo:BigUint64Array.of(at('earn')),
    refFrom:BigUint64Array.of(at('shop') + 4n), refTo:BigUint64Array.of(text.addr), refKind:Uint8Array.of(1),
    kinds:new Uint8Array(built.codeBytes.length / 4), kindsCovered:built.codeBytes.length / 4 }, symbols, regions[0]);
  return { built, regions, symbols, program, at, text };
}

test('REG-QUERY-INDICES: questions share the sorted calls and references until the names or functions change', () => {
  const { program, symbols, at, text } = game();
  const read = () => {
    const pair = queryIndices({ program, symbols });
    assert.deepEqual(pair.program.callersOf(at('earn')).map(r => r.addr), [at('shop')]);
    assert.equal(pair.program.functionsReferencing(text.addr).length, 1);
    return pair;
  };
  const before = getWasmCallCount(SORT), first = read(), sorted = getWasmCallCount(SORT);
  assert.ok(sorted > before);
  assert.equal(read(), first);
  assert.equal(getWasmCallCount(SORT), sorted, 'the second question sorted the program again');

  // Negative controls: a rename, a new function and another program each end it.
  symbols.addNames([{ addr:at('shop'), name:'Shop::buy' }]);
  const named = read();
  assert.notEqual(named, first);
  assert.equal(named.symbols.nameAt(at('shop')), 'Shop::buy');
  symbols.addFunctions([at('shop') + 8n]);
  const split = queryIndices({ program, symbols });
  assert.notEqual(split, named);
  assert.equal(split.program.functionStartOf(at('shop') + 8n), at('shop') + 8n);
  const other = game();
  assert.notEqual(queryIndices(other), split);
  assert.notEqual(queryIndices({ program, symbols:other.symbols }).symbols, split.symbols);
});

test('REG-QUERY-INDICES: the texts by function follow the list of texts and its length', () => {
  const { program:source, symbols, at, text } = game();
  const { program } = queryIndices({ program:source, symbols }), rows = [{ addr:text.addr, text:text.text }];
  const known = stringsByFunction(program, rows);
  assert.deepEqual(known.get(at('shop')), ['medal_total']);
  assert.equal(stringsByFunction(program, rows), known);
  assert.notEqual(stringsByFunction(program, [...rows]), known);
  rows.push({ addr:text.addr + 64n, text:'later' });
  assert.notEqual(stringsByFunction(program, rows), known);
  assert.equal(stringsByFunction(program, null), null);
});

test('REG-OBJC-ONCE: Objective-C lists are read once for the same symbols and file', async () => {
  const base = 0x100000000n, data = base + 0x20000n, text = base + 0x1000n;
  const bytes = new Uint8Array(65536), dv = new DataView(bytes.buffer);
  const write = (off, value) => bytes.set(new TextEncoder().encode(value + '\0'), off);
  dv.setBigUint64(0, data + 0x100n, true);
  dv.setBigUint64(0x120, data + 0x200n, true);
  dv.setBigUint64(0x218, data + 0x3000n, true);
  dv.setBigUint64(0x220, data + 0x5000n, true);
  dv.setUint32(0x5000, 24, true);
  dv.setUint32(0x5004, 1, true);
  dv.setBigUint64(0x5008, data + 0x7000n, true);
  dv.setBigUint64(0x5018, text, true);
  write(0x3000, 'Shop');
  write(0x7000, 'buy:');
  const make = () => {
    const regions = [
      { id:'t', section:'__text', segment:'__TEXT', vmAddr:text, size:128n, exec:true, fileOffset:0x9000 },
      { id:'c', section:'__objc_classlist', segment:'__DATA', vmAddr:base + 0x4000n, size:8n, fileOffset:0 },
      { id:'d', section:'__data', segment:'__DATA', vmAddr:data, size:BigInt(bytes.length), fileOffset:0 },
    ];
    const state = { regions, file:bytes, sliceIndex:0 };
    return { state, backend:{ gen:1 }, patches:{ size:0, version:0 }, store:{ get:key => state[key] ?? null },
      symbols:new SymbolIndex({ funcs:BigUint64Array.of(text + 64n) }) };
  };
  const app = make(), read = (options = {}) => App.prototype.recoverRangeAppleMetadata.call(app, { autoWasm:true, ...options });
  const passes = async options => { const n = getWasmCallCount('auto_objc'); await read(options); return getWasmCallCount('auto_objc') - n; };
  const once = await passes();
  assert.ok(once > 0);
  assert.equal(app.symbols.nameAt(text), '-[Shop buy:]');
  assert.equal(await passes(), 0, 'the second question read the lists again');
  assert.equal(app.symbols.nameAt(text), '-[Shop buy:]');
  // Everything the names were read from ends it.
  const changes = [
    () => { app.symbols = new SymbolIndex({ funcs:BigUint64Array.of(text + 64n) }); },
    () => { app.backend.gen++; },
    () => { app.state.file = bytes.slice(); },
    () => { app.state.regions = [...app.state.regions]; },
    () => { app.state.sliceIndex = 1; },
    () => { app.patches.version++; },
  ];
  for (const change of changes) {
    change();
    assert.equal(await passes(), once, String(change));
    assert.equal(await passes(), 0, String(change));
    assert.equal(app.symbols.nameAt(text), '-[Shop buy:]');
  }
  // A manual read cannot stand in for the automatic one, nor a read that failed.
  app.symbols = new SymbolIndex({ funcs:BigUint64Array.of(text + 64n) });
  assert.equal(await passes({ autoWasm:false }), 0);
  assert.equal(await passes(), once);
  app.symbols = new SymbolIndex({ funcs:BigUint64Array.of(text + 64n) });
  await assert.rejects(read({ signal:AbortSignal.abort() }).then(() => { throw new Error('not read'); }));
  assert.equal(await passes(), once);
});

test('REG-EVIDENCE-STRINGS-ONCE: the overview and a question at the same time get one list', async () => {
  // A float stands before the text and the code points behind it.
  const base = 0x100900000n, bytes = new Uint8Array([0, 0, 0x80, 0x3f, ...new TextEncoder().encode('通信エラー'), 0]);
  const region = { id:'const', segment:'__TEXT', section:'__const', vmAddr:base, fileOffset:0n, size:BigInt(bytes.length) };
  const rows = Object.assign([{ addr:base + 3n, text:'?通信エラー', byteLength:16, region }], { complete:true });
  const program = { refFrom:BigUint64Array.of(0x100000000n), refTo:BigUint64Array.of(base + 4n), refKind:Uint8Array.of(0), refCount:1 };
  const read = async (address, length) => {
    const start = Number(address - base);
    return start >= 0 && start < bytes.length ? { bytes:bytes.slice(start, start + length) } : { found:false };
  };
  let reads = 0;
  const input = { rows, program, automatic:true, read:async (...args) => { ++reads; return read(...args); } };
  await sharedEvidenceStrings({ ...input, program:{ ...program } });
  const alone = reads;
  assert.ok(alone > 0);

  reads = 0;
  const [one, two] = await Promise.all([sharedEvidenceStrings(input), sharedEvidenceStrings(input)]);
  assert.equal(two, one, 'an index keyed by the list is built again for the other copy');
  assert.equal(reads, alone);
  assert.equal(await sharedEvidenceStrings(input), one);
  assert.deepEqual(one.map(r => [r.text, r.addr]), [['通信エラー', base + 4n]]);

  // The first caller is cancelled: the others still get the list, once.
  const cancelled = { ...input, program:{ ...program } }, stop = new AbortController();
  reads = 0;
  const all = await Promise.allSettled([
    sharedEvidenceStrings({ ...cancelled, check:() => stop.signal.throwIfAborted() }), sharedEvidenceStrings(cancelled), sharedEvidenceStrings(cancelled),
    (async () => stop.abort())()]);
  assert.deepEqual(all.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
  assert.equal(all[1].value, all[2].value);
  assert.deepEqual(all[1].value, one);
  // A waiting caller that is cancelled does not get the list.
  const waiting = { ...input, program:{ ...program } };
  const [kept, left] = await Promise.allSettled([sharedEvidenceStrings(waiting),
    sharedEvidenceStrings({ ...waiting, check:() => { throw new Error('cancelled'); } })]);
  assert.deepEqual([kept.status, left.status], ['fulfilled', 'rejected']);
  // Other rows and the explicit JavaScript mode do not share it.
  const both = { ...input, program:{ ...program } };
  const [js, engine, other] = await Promise.all([sharedEvidenceStrings({ ...both, automatic:false, arm64:true }), sharedEvidenceStrings(both),
    sharedEvidenceStrings({ ...both, rows:Object.assign([...rows], { complete:true }) })]);
  assert.notEqual(js, engine);
  assert.notEqual(other, engine);
  assert.deepEqual(js, engine);
});

test('REG-QUESTION-FIRST, REG-QUERY-INDICES: a question during the overview is answered first, from the same indexes', async () => {
  const run = async (question) => {
    const { built, regions, symbols, program, text } = game();
    const blob = new Blob([built.codeBytes]);
    const app = {
      backend:{ gen:1, file:{ size:blob.size, slice:(a, b) => blob.slice(a, b) } }, symbols, fields:null, program,
      ensureShapes:async () => null, ensureAutoShapes:async () => null, ensureRecognition:async () => null,
      imageBase:0x100000000n, codeRegion:() => regions[0],
      store:{ get:key => ({ regions, sliceIndex:0, architecture:'arm64' })[key] ?? null },
      analysisQueries:{ snapshot:async () => ({ snapshotId:'synthetic' }), binaryInfo:async () => ({}) },
    };
    const service = new InvestigationService(app), strings = Object.assign([{ addr:text.addr, text:text.text }], { complete:true });
    service.buildProgram = async () => program;
    service.collectStrings = async () => strings;
    const during = [];
    let answer = null, asking = false;
    const { report } = await service.overview({ onProgress:value => {
      if (asking) during.push(value.phase);
      if (question && !answer && value.phase === 'goals') {
        asking = true;
        answer = service.investigate(compileGoal('medal').goal, { budget:{ pinpoint:4 } }).finally(() => { asking = false; });
      }
    } });
    return { service, report, answer:await answer, during };
  };
  const plain = value => JSON.stringify(value, (key, v) => typeof v === 'bigint' ? String(v)
    : key === 'context' || key === 'elapsedMs' || key === 'candidateId' ? undefined : v);
  const quiet = await run(false), before = getWasmCallCount(SORT), busy = await run(true);
  assert.equal(plain(busy.report), plain(quiet.report));
  // The step that was already running may finish. No other one may start.
  assert.ok(busy.during.length <= 1, busy.during.join());
  const sorts = getWasmCallCount(SORT) - before;
  const alone = await quiet.service.investigate(compileGoal('medal').goal, { budget:{ pinpoint:4 } });
  assert.equal(plain(alone.ranked), plain(busy.answer.ranked));
  assert.equal(plain(alone.pin), plain(busy.answer.pin));
  const again = getWasmCallCount(SORT);
  await run(false);
  assert.equal(sorts, getWasmCallCount(SORT) - again, 'the question sorted the program again');
});
