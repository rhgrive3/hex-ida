import assert from 'node:assert/strict';
import test from 'node:test';
import { autoVerificationAllowed, createAutoControl } from '../js/analysis/auto-control-wasm.js';
import { requireAutoBatch } from '../js/core/wasm-auto-batch.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';
import { autoAnalyze } from '../js/auto.js';

const report = () => ({ goals: [], pinned: [], confirmed: [], settled: [], unsettled: [], stats: {} });
const pin = (kind, verdict, probability, verified = 1) => ({
  kind, verdict, top: { fusion: { identifying: 1, verified, probability } },
});
const inputs = { fields: { classCount: 1 }, analyze() {} };

test('no JS retry for a disabled, absent, rejected, or trapping automatic engine', async () => {
  const previous = globalThis.HEX_ENGINE;
  let touched = false;
  try {
    globalThis.HEX_ENGINE = 'js';
    await assert.rejects(autoAnalyze({ onProgress() { touched = true; } }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'auto_control' });
    assert.equal(touched, false);
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
  for (const [name, callback] of [
    ['absent', () => true], ['hex_auto_control', () => null],
    ['hex_auto_control', () => { throw new WebAssembly.RuntimeError('unreachable'); }],
  ]) {
    assert.throws(() => requireAutoBatch('control_test', name, 8, callback),
      { code: 'AUTO_WASM_REQUIRED', domain: 'control_test' });
  }
  assert.ok(createAutoControl({}, 1).hasBudget);
});

test('interleaved reports keep purses separate, including fractional limits and disabled modes', () => {
  const a = createAutoControl({ ...inputs, pinpointBudget: 5.5, pinpointLocationBudget: 0 }, 20);
  const b = createAutoControl({ ...inputs, pinpointBudget: ['0'], pinpointPerGoal: 1 }, 20);
  const x = report(), y = report();
  a.order([], x); b.order([], y);
  const left = a.begin([1]), right = b.begin([2]);
  assert.equal(left().budget.left, 5.5);
  assert.equal(right().budget.left, 1);
  assert.equal(left(null, 2).mode, 'function');
  assert.equal(right(null, 0).mode, '');
  assert.equal(left(null, 0).mode, '');
  a.finish(x); b.finish(y);
  assert.equal(x.stats.pinpointUsed, 5.5);
  assert.equal(y.stats.pinpointUsed, 1);
  assert.equal(y.stats.pinpointBudget, 480);
  assert.deepEqual(x.stats.pinpointModes, { field: 1, location: 0, function: 1 });
});

test('per-check debits stay in WASM and cannot overdraw a fractional mode limit', () => {
  const control = createAutoControl({ ...inputs, pinpointBudget: 2, pinpointFieldBudget: 0.25 }, 1);
  const r = report();
  control.order([], r);
  const next = control.begin([1]);
  const field = next().budget;
  assert.equal(autoVerificationAllowed(field, true, 0, 0), false);
  assert.equal(field.left, 0.25);
  assert.equal(autoVerificationAllowed(field, true, 0, 1), true);
  assert.equal(field.left, 0);
  assert.equal(autoVerificationAllowed(field, true), false);
  const location = next(null, field.left).budget;
  assert.equal(location.left, 1.75);
  assert.equal(autoVerificationAllowed(location, false, 48), false);
  assert.equal(autoVerificationAllowed(location, false, 47), true);
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => autoVerificationAllowed(location, true),
      { code: 'AUTO_WASM_REQUIRED', domain: 'auto_control' });
    assert.equal(location.left, 1.75);
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('confirmed fields short-circuit, ties need independent verification, unusable alternatives stay out', () => {
  const c = createAutoControl(inputs, 20), r = report();
  c.order([], r);
  const field = pin('field', 'confirmed', 0.99);
  let next = c.begin([1]);
  assert.equal(next().mode, 'field');
  assert.equal(next(field, 7).best, field);
  const multiple = { ...pin('function', 'ambiguous', 0.995), tiedVerified: 2 };
  const alternative = pin('location', 'ambiguous', 0.98);
  next = c.begin([1]);
  next();
  assert.equal(next(null, 7).mode, 'location');
  assert.equal(next(alternative, 7).mode, 'function');
  assert.equal(next(multiple, 12).best, multiple);
  assert.deepEqual(multiple.alternatives, [alternative]);
  assert.equal(multiple.value, alternative);
  const weak = { ...pin('function', 'ambiguous', 1, 0), tiedVerified: 2 };
  r.pinned.push(multiple, weak, field);
  c.finish(r);
  assert.deepEqual(r.multiple, [multiple]);
  assert.deepEqual(r.settled, [field, multiple]);
  assert.deepEqual(r.unsettled, [weak]);
});

test('stable semantic ordering, per-goal deep cap and distinct 64-bit target addresses', () => {
  const c = createAutoControl({ ...inputs, deepLimit: Infinity }, 3), r = report();
  const entries = [2, 3, 3].map((score, id) => ({ goal: { id }, ranked: {
    candidates: [{ score }], matchedStrings: [],
    semanticCandidates: [{ addr: 1n << 63n }, { addr: (1n << 63n) + BigInt(id) }, { addr: 42n }],
  } }));
  c.order(entries, r);
  assert.deepEqual(r.goals.map(g => g.goal.id), [1, 2, 0]);
  r.notable = [{ addr: 1n << 63n }, { addr: 7n }];
  assert.deepEqual(c.targets(r, new Map(entries.entries())).map(t => t.addr),
    [(1n << 63n), (1n << 63n) + 1n, (1n << 63n) + 2n, 7n]);
});

test('control ABI rejects malformed headers, lengths, commands and counts', () => {
  const ex = getHexEngineExports();
  const ptr = ex.hex_engine_scratch_alloc(376);
  try {
    for (const args of [[0,376,0,1],[ptr+1,376,0,1],[ptr,368,0,1],[ptr,376,6,0],
      [ptr,376,0,257],[ptr,376,1,1],[ptr,376,2,4],[ptr,376,4,0xffffffff]]) {
      assert.notEqual(ex.hex_auto_control(...args), 0);
    }
  } finally { ex.hex_engine_scratch_reset(); }
});

test('automatic section reads and file header labels are native even on small files', async () => {
  const { scanBinaryRegionsCrypto } = await import('../js/analysis/crypto-entropy.js');
  const data = new Uint8Array(8192);
  data.set([0x1f,0x8b,8]); data.set([0xfd,0x37,0x7a,0x58,0x5a,0],4096);
  const file = new Blob([data]);
  const regions = [
    { section:'__text',size:4096n,vmAddr:0n,fileOffset:0n,exec:true },
    { section:'__CONST',size:4096n,vmAddr:4096n,fileOffset:4096n },
  ];
  const options = { threshold:0, autoWasm:true };
  const result = await scanBinaryRegionsCrypto(file,regions,options);
  assert.deepEqual(result.highEntropy.map(w=>w.kind),['compressed:xz','compressed:gzip']);
  assert.deepEqual(result,await scanBinaryRegionsCrypto(file,regions,{ threshold:0 }));
});

test('overview keeps separate reason limits and matches exact 64-bit addresses', async () => {
  const { numericLeadRows } = await import('../js/analysis/auto-control-wasm.js');
  const a = 0x20000000000000n;
  const anchors = [a,a,a+1n,a+2n].map(addr=>({addr}));
  const sources = [a,a,a+3n,a+4n,a+5n].map(addr=>({addr}));
  const rows = numericLeadRows({anchors,sources});
  assert.deepEqual(rows.map(row=>row.addr),[a,a+1n,a+3n,a+4n]);
  assert.deepEqual(rows[0].reasons.map(r=>r.code),['threshold-input-return','threshold-coefficient']);
  assert.ok(rows.every(row=>row.structuralOnly && !row.score));
  // REG-NUMERIC-LEAD-ANCHOR: both new slots are used before the source at an anchor.
  const late = numericLeadRows({anchors:[{addr:1n},{addr:2n}],sources:[3n,4n,5n,1n].map(addr=>({addr}))});
  assert.deepEqual(late.map(row=>row.addr),[1n,2n,3n,4n]);
  assert.deepEqual(late[0].reasons.map(r=>r.code),['threshold-input-return','threshold-coefficient']);
});

test('WASM selects unseen offsets across transfer boundaries without rounding', async () => {
  const { autoEvidence } = await import('../js/analysis/auto-fusion-wasm.js');
  const keys = Array(32768).fill('-8').concat(['-8','0','9007199254740993','9007199254740992']);
  const scan = autoEvidence.location.missingOffsets(keys,new Set(['0']));
  assert.deepEqual(scan.map(item=>item.offset),[-8n,9007199254740993n,9007199254740992n]);
});

test('API edges preserve first occurrence per caller and cap across WASM pages', async () => {
  const {apiEdges}=await import('../js/analysis/auto-control-wasm.js');
  const callTo=Array(8192).fill(1n).concat([0n,1n,2n,3n,...Array.from({length:18},(_,i)=>BigInt(4+i)),1n]);
  const callFrom=callTo.map((_,i)=>i===callTo.length-1 ? 0n : 0x20000000000001n);
  const program={callFrom,callTo,functionStartOf:va=>va};
  const exact=va=>({name:'api'+va,kind:va===0n?0:va===3n?3:va===2n?2:1});
  const byFn=apiEdges(program,{exact});
  assert.deepEqual(byFn.get(0n),['api1']);
  assert.deepEqual(byFn.get(callFrom[0]),['api1','api2',...Array.from({length:14},(_,i)=>'api'+(4+i))]);
  assert.deepEqual(apiEdges(program,{nameAt:va=>'api'+va,isFunctionStart:va=>va===0n||va===3n}),byFn);
});

test('REG-API-BLOCK: native symbol joins respect duplicate precedence, kind and overrides',async()=>{
  const {apiEdges}=await import('../js/analysis/auto-control-wasm.js');
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {getWasmCallCount}=await import('../js/core/wasm-telemetry.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const max=0xffffffffffffffffn;
  const sym=new SymbolIndex({funcs:BigUint64Array.of(8n,32n),addrs:BigUint64Array.of(0n,0n,1n,max),
    names:['old','first','hidden','last'],kinds:Uint8Array.of(1,2,0,1)});
  const p=new ProgramIndex({callFrom:BigUint64Array.of(8n,9n,8n,8n,8n),
    callTo:BigUint64Array.of(max,0n,1n,3n,max)},sym);
  const {program,symbols}=autoIndices(p,sym);
  const before=getWasmCallCount('auto_structure.41');
  assert.deepEqual(apiEdges(program,symbols),new Map([[8n,['last','first']]]));
  assert.equal(getWasmCallCount('auto_structure.41')-before,1);
  sym.renames.set('0','custom');
  assert.deepEqual(apiEdges(program,symbols),new Map([[8n,['last']]]));
  sym.renames.clear();
  sym.addrs=BigUint64Array.of(max,1n,0n,0n);
  assert.deepEqual(apiEdges(program,symbols),new Map([[8n,['old','last','first']]]));
  symbols.exact=()=>({kind:1,name:'provider'});
  assert.deepEqual(apiEdges(program,symbols),new Map([[8n,['provider']]]));
  assert.equal(getWasmCallCount('auto_structure.41')-before,1);
});

test('C9-008 malformed identities and positions never consume a deep target slot', () => {
  const pairs = [[NaN, 0], [1, NaN], [Infinity, 0], [2, -Infinity], [1, 0], [1, 1], [2, 2], [3, 1]];
  const n = pairs.length, words = 47 + 3 * n + 1;
  const ex = getHexEngineExports(), ptr = ex.hex_engine_scratch_alloc(words * 8);
  try {
    const d = new Float64Array(ex.memory.buffer, ptr, words);
    d.fill(0);
    d.set([2, 1], 5); // deep limit, enabled
    d.set(pairs.flat(), 47);
    assert.equal(ex.hex_auto_control(ptr, d.byteLength, 4, n), 0);
    assert.equal(d.at(-1), 2);
    assert.deepEqual([...d.slice(47 + 2 * n, 47 + 2 * n + 2)], [4, 7]);
  } finally { ex.hex_engine_scratch_reset(); }
});
