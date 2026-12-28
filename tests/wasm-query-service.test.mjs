/**
 * REG-QUERY-STRICT: the investigation service answers a typed ARM64 request
 * with the engine or with AUTO_WASM_REQUIRED, never with a JavaScript stand-in.
 *
 * Every engine export that a request uses is made to trap once. A step that
 * quietly recomputed its part in JavaScript would let the request succeed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileGoal } from '../js/goalc.js';
import { InvestigationService } from '../js/analysis/investigation-service.js';
import { searchInvestigationStrings } from '../js/analysis/investigation-string-search.js';
import { scanStrings } from '../js/binary/strings.js';
import { getFallbackCounts, resetAllTelemetry } from '../js/core/wasm-telemetry.js';
import { resetHexEngineForTest } from '../js/core/hex-engine-bridge.js';
import { storedValueNote } from '../js/ui/auto-report-view.js';
import { FILLER, Program, helper } from './helpers/state-key-program.mjs';

let used = new Set(), broken = null;
const Instance = WebAssembly.Instance;
WebAssembly.Instance = class extends Instance {
  constructor(module, imports) {
    super(module, imports);
    const exports = Object.fromEntries(Object.entries(this.exports).map(([name, value]) => [name,
      typeof value !== 'function' ? value : (...args) => {
        used.add(name);
        if (name === broken) throw new WebAssembly.RuntimeError('unreachable');
        return value(...args);
      }]));
    Object.defineProperty(this, 'exports', { value:exports });
  }
};
resetHexEngineForTest();

function service(architecture = 'arm64') {
  const p = helper(new Program());
  p.saver('save', [...FILLER, ['medal', 0x180]]).bump('earn', 0x180).bump('other', 0x100);
  const built = p.build(), blob = new Blob([built.codeBytes]), funcs = built.symbols.funcs;
  const regions = built.regions.map(r => r.exec ? { ...r, size:BigInt(built.codeBytes.length) } : r);
  const names = new Map([...built.at].map(([name, addr]) => [addr, name === 'earn' ? 'Shop::addMedal' : null]));
  const start = a => funcs.findLast(f => f <= a) ?? null;
  const symbols = { ...built.symbols, functionCount:funcs.length, nameAt:a => names.get(a) ?? null,
    functionAt:a => ({ start:a, end:a + 4n }), functionStartAt:start };
  const program = { gen:1, graphCompleteness:{ complete:true }, statsComplete:true, symbols, regions,
    functionsReferencing:() => [], functionRange:a => ({ start:start(a), end:funcs.find(f => f > a) ?? start(a) + 64n }),
    functionStartOf:start, calleesOf:() => [], callersOf:() => [], callsOf:() => [], stringsOf:() => [], callCountOf:() => 0,
    statsOf:() => ({ total:16, numeric:1, cmp:0, store:1, covered:true }) };
  const app = {
    backend:{ gen:1, file:{ size:blob.size, slice:(a, b) => blob.slice(a, b) } }, symbols, fields:null, program,
    ensureShapes:async () => null, imageBase:0x100000000n, codeRegion:() => regions[0],
    store:{ get:key => ({ regions, sliceIndex:0, architecture })[key] ?? null },
    analysisQueries:{ snapshot:async () => ({ snapshotId:'synthetic' }), binaryInfo:async () => ({}) },
  };
  const svc = new InvestigationService(app);
  svc.buildProgram = async () => program;
  svc.collectStrings = async () => Object.assign([{ addr:0x100800f00n, text:'medal_total' }], { complete:true });
  return { svc, earn:built.at.get('earn') };
}
const ask = (svc, text) => svc.investigate(compileGoal(text).goal, { budget:{ pinpoint:4 } });
const REQUESTS = ['メダルを増やす処理', 'medal'];

test('REG-QUERY-STRICT: arm64 and arm64e requests are answered without any engine fallback', async () => {
  for (const architecture of ['arm64', 'arm64e']) for (const text of REQUESTS) {
    const { svc, earn } = service(architecture);
    resetAllTelemetry();
    const result = await ask(svc, text);
    assert.equal(result.ranked.candidates[0].addr, earn, text);
    assert.deepEqual(getFallbackCounts(), {}, `${architecture} ${text}`);
  }
});

test('REG-QUERY-STRICT: a trap in any export ends the request with a reason code, and the next one recovers', async () => {
  // Memory management is not a computation with a JavaScript twin.
  const computes = name => /^hex_/.test(name) && !/scratch|_reset$|_init$|_alloc$/.test(name);
  used = new Set();
  await ask(service().svc, REQUESTS[0]);
  const names = [...used].filter(computes);
  assert.ok(names.length >= 5, names.join());
  for (const name of names) {
    broken = name;
    try {
      await assert.rejects(ask(service().svc, REQUESTS[0]), error => {
        assert.equal(error.code, 'AUTO_WASM_REQUIRED', `${name}: ${error.stack}`);
        assert.ok(error.domain, name);
        return true;
      }, name);
    } finally { broken = null; }
    const { svc, earn } = service();
    assert.equal((await ask(svc, REQUESTS[0])).ranked.candidates[0].addr, earn, `after ${name}`);
  }
});

test('REG-QUERY-STRICT: literals that the index has not reached are decoded by the engine only', async () => {
  const bytes = new TextEncoder().encode('\0medal_total\0');
  const region = { id:'c', vmAddr:0x1000n, fileOffset:0n, size:BigInt(bytes.length) };
  const search = () => searchInvestigationStrings({ goal:compileGoal('medal').goal, rows:[], regions:[region],
    read:async () => ({ bytes, fileOffset:0n }), checkCurrent() {}, scoreTexts:texts => texts.map(() => 1) });
  assert.ok((await search()).some(row => row.text === 'medal_total'));
  const image = { bytes, endian:'little', offsetToAddress:off => off };
  broken = 'hex_string_scan_ranges';
  try {
    await assert.rejects(search(), { code:'AUTO_WASM_REQUIRED' });
    // The manual tool still reads the same bytes in the explicit JavaScript mode.
    assert.equal(scanStrings(image, { _engine:'js' })[0].text, 'medal_total');
  } finally { broken = null; }
});

test('REG-QUERY-STRICT: the text between ELF loader tables is read, the tables are not', async () => {
  const file = new TextEncoder().encode('\0medal_total\0/lib/ld-medal.so\0medal_count\0');
  const table = { start:0x10dn, end:0x11dn, interpreter:true };
  const region = { id:'load', vmAddr:0x5000n, fileOffset:0x100n, size:BigInt(file.length), stringMetadataRanges:[table] };
  const rows = await searchInvestigationStrings({ goal:compileGoal('medal').goal, rows:[], regions:[region],
    read:async (address, length) => ({ bytes:file.slice(Number(address - 0x5000n), Number(address - 0x5000n) + length), fileOffset:0x100n + address - 0x5000n }),
    checkCurrent() {}, scoreTexts:texts => texts.map(() => 1) });
  const ascii = rows.filter(row => /^[\x20-\x7e]+$/.test(row.text));
  assert.deepEqual(ascii.map(row => [row.text, row.addr]).sort(), [['medal_count', 0x501en], ['medal_total', 0x5001n]]);
  assert.deepEqual(rows.queryCoverage.uncoveredIntervals, []);
  // The index stopped at +6, inside the first text. Its clipped row goes.
  const clipped = Object.assign([{ addr:0x5001n, text:'medal', region }], { complete:false });
  const resumed = await searchInvestigationStrings({ goal:compileGoal('medal').goal, rows:clipped, regions:[region], covered:new Map([[region, 6n]]),
    read:async (address, length) => ({ bytes:file.slice(Number(address - 0x5000n), Number(address - 0x5000n) + length), fileOffset:0x100n + address - 0x5000n }),
    checkCurrent() {}, scoreTexts:texts => texts.map(() => 1) });
  assert.deepEqual(resumed.filter(row => /^[\x20-\x7e]+$/.test(row.text)).map(row => [row.text, row.addr]).sort(),
    [['medal_count', 0x501en], ['medal_total', 0x5001n]]);
});

test('REG-QUERY-STRICT: a failed step is named and asked again, not remembered as "nothing found"', async () => {
  const { svc } = service(), goal = compileGoal(REQUESTS[0]).goal, callersOf = svc.app.program.callersOf;
  let broken = true;
  // Fails in the value search only, as a module does that cannot be loaded.
  svc.app.program.callersOf = (...args) => {
    if (broken && /auto-function-wasm/.test(new Error().stack)) throw new TypeError('broken step');
    return callersOf(...args);
  };
  const failed = await svc.investigate(goal, { budget:{ pinpoint:4 } });
  assert.ok(failed.ranked.notes.includes('pinpoint-failed'), failed.ranked.notes.join());
  assert.equal(svc.pinCache.size, 0);
  assert.match(storedValueNote(failed.ranked.notes), /失敗|failed/);
  broken = false;
  const again = await svc.investigate(goal, { budget:{ pinpoint:4 } });
  assert.ok(!again.ranked.notes.includes('pinpoint-failed'));
  assert.ok(again.pin?.candidates?.length);
});
