/**
 * Pseudo-C of functions above 24 KB. The instruction model stops at 6,000
 * rows; the engine used to get only that prefix, or refused the function.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { analyzeFunction } from '../../js/analyze.js';
import { CHUNK_ROWS } from '../../js/backend.js';
import { wasmDecompileArm64Function, arm64DecompileLimit } from '../../js/core/hex-engine-bridge.js';
import { decompile } from '../../js/decompile.js';
import { entryIsNotCode } from '../../js/analysis/function-end-proof.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
import { AnalysisQueryAPI } from '../../js/analysis/query/api.js';
import {
  decompileOffThread, runDecompileFallbackInWorker, setDecompileFallbackClientForTest,
} from '../../js/platform/decompile-rpc.js';
import { SymbolIndex } from '../../js/symbols.js';
import { reasonText } from '../../js/ui/primitives.js';

const BASE = 0x100000000n;

// Groups of: ldr w8,[x0,#4*(i%1024)]; cbz w8,+12; add w8,w8,#k; str w8,[x0,...]
function branchy(groups) {
  const rows = [];
  for (let i = 0; i < groups; i++) {
    const slot = (i % 1024) << 10, k = 1 + i % 4000, at = BASE + BigInt(rows.length * 4);
    rows.push(['ldr', `w8, [x0, #${(i % 1024) * 4}]`, 0xb9400008 | slot]);
    rows.push(['cbz', `w8, #0x${(at + 16n).toString(16)}`, 0x34000068]);
    rows.push(['add', `w8, w8, #${k}`, 0x11000108 | (k << 10)]);
    rows.push(['str', `w8, [x0, #${(i % 1024) * 4}]`, 0xb9000008 | slot]);
  }
  rows.push(['mov', 'w0, #42', 0x52800540], ['ret', '', 0xd65f03c0]);
  return rows;
}

function backend(rows) {
  return {
    async fetchChunk(_region, chunk) {
      const mn = [], ops = [], bytes = new Uint8Array(CHUNK_ROWS * 4), view = new DataView(bytes.buffer);
      for (let i = 0; i < CHUNK_ROWS; i++) {
        const row = rows[chunk * CHUNK_ROWS + i];
        mn.push(row?.[0] ?? '');
        ops.push(row?.[1] ?? '');
        if (row) view.setUint32(i * 4, row[2] >>> 0, true);
      }
      return { mn, ops, bytes };
    },
    async readAt() { return { found:false }; },
  };
}

function analyze(rows) {
  const region = { id:'r0', vmAddr:BASE, size:BigInt(rows.length) * 4n };
  return analyzeFunction(backend(rows), region, 0, rows.length - 1, null, null, { texts:false });
}

const branches = (out) => out.pseudocode.split('if (').length - 1;
const options = { addr:BASE, name:'f', architectureId:'arm64', symbolFor:() => null, engineOnly:true, globalDataDisplay:true };

test('REG-LARGE-FUNCTION-WORDS: the engine gets every word although the model stops at 6,000 rows', async () => {
  const rows = branchy(2500);
  const res = await analyze(rows);
  assert.equal(res.model.instructions.length, 6000);
  assert.equal(res.model.truncated, true);
  assert.deepEqual([...res.model.codeWords], rows.map(r => r[2] >>> 0));
  assert.equal(res.tailInstructions.length, rows.length - 6000);
  const out = decompile(res.model, options);
  assert.equal(branches(out), 2500);
  assert.match(out.pseudocode, /return 42;/);
  assert.equal(out.wholeFunction, true);
  assert.ok(!out.warnings.some(w => w.startsWith('truncated-input')), out.warnings.join());

  // A function that fits the model keeps the old path and gets no new field.
  const small = await analyze(branchy(10));
  assert.equal(small.model.codeWords, undefined);
  assert.equal(small.tailInstructions, undefined);
  assert.equal(decompile(small.model, options).wholeFunction, undefined);
});

test('REG-LARGE-FUNCTION-WORDS: words that are not the model of this address are not used', async () => {
  const { model } = await analyze(branchy(1700));
  model.codeWords = model.codeWords.map((word, i) => i === 5999 ? 0xd503201f : word);
  const out = decompile(model, options);
  assert.equal(out.wholeFunction, undefined);
  assert.ok(out.warnings.includes('truncated-input'));
  assert.ok(branches(out) <= 1500);
});

test('#10273: oversized requests stop before symbol lookup or binary reads', () => {
  const words = new Uint32Array(32769).fill(0xd503201f);
  words[0] = 0x94010000;
  let lookups = 0;
  const result = wasmDecompileArm64Function({ ...options, words, baseAddr:BASE,
    symbolFor() { ++lookups; return null; }, readBytes() { ++lookups; return null; } });
  assert.equal(result, null);
  assert.equal(arm64DecompileLimit(), 'size');
  assert.equal(lookups, 0);
});

test('REG-LARGE-FUNCTION-PREFIX: a function above the limit gives the longest accepted prefix and says so', async () => {
  const { model } = await analyze(branchy(8500)); // 34,002 words; the engine takes 32,768.
  const out = decompile(model, options);
  assert.equal(out.wholeFunction, undefined);
  assert.equal(out.completeness, 'partial');
  const note = out.warnings.find(w => w.startsWith('truncated-input:'));
  const [, shown, all] = /^truncated-input:(\d+)\/(\d+)$/.exec(note).map(Number);
  assert.equal(all, 34002);
  assert.ok(shown > 6000 && shown < all, note);
  assert.ok(branches(out) >= Math.floor(shown / 4) - 1);
  assert.ok(!/return 42;/.test(out.pseudocode));
  assert.throws(() => decompile(model, { ...options, wholeOnly:true }), { code:'AUTO_WASM_REQUIRED', limit:'size' });
  // REG-LARGE-FUNCTION-LEASE: the attempts above must not use up the engine.
  assert.equal(branches(decompile((await analyze(branchy(1000))).model, options)), 1000);
});

function query(rows, range) {
  const state = { architecture:'arm64', canDisassemble:true, instructionAlignment:4 };
  const app = {
    engineOnly:true, store:{ get:key => state[key] ?? null },
    symbols:new SymbolIndex({ addrs:BigUint64Array.of(BASE), names:['f'], funcs:BigUint64Array.of(BASE) }),
    backend:{ ...backend(rows), gen:1, binaryId:`bin_sha256_${'b'.repeat(64)}`, formatId:'mach-o', platformInfo:{ capability:{ architecture:'arm64' } } },
    validatedFunctionRange:() => ({ ok:true, start:BASE, end:BASE + BigInt(rows.length) * 4n,
      region:{ id:'r0', vmAddr:BASE, size:BigInt(rows.length) * 4n, exec:true }, function:{ start:BASE, end:null }, ...range }),
  };
  return new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
}

test('REG-LARGE-FUNCTION-WORDS: the end of a large function is proven from all of its instructions', async () => {
  const unproven = { complete:false, reason:'function-end-unproven' };
  const show = async (rows) => {
    const api = query(rows, unproven);
    return api.decompile(await api.snapshot(), BASE, { globalDataDisplay:true });
  };
  // nop padding after the last RET belongs to the window, not to the function.
  const whole = await show([...branchy(1700), ['nop', '', 0xd503201f], ['nop', '', 0xd503201f]]);
  assert.equal(whole.completeness, 'complete');
  assert.equal(branches(whole.value), 1700);
  assert.ok(!('tailInstructions' in whole.value));
  // An indirect branch near the end leaves the end open.
  const rows = branchy(1700);
  rows[rows.length - 2] = ['br', 'x9', 0xd61f0120];
  const open = await show(rows);
  assert.equal(open.completeness, 'partial');
});

test('REG-LARGE-FUNCTION-WORKER: a large function runs in a worker with its own engine', async () => {
  const { model } = await analyze(branchy(1700));
  const calls = [];
  let answer;
  const client = {
    generation:1, isDisposed:false, disposed:0,
    // The next attempt would create a real worker: offer this one again.
    dispose() { this.disposed++; setDecompileFallbackClientForTest(client); },
    async initWasm() { return { ok:true, value:{ compiled:true } }; },
    async loadBinary() { return { ok:true, value:{} }; },
    async releaseBinary() { return { ok:true, value:{} }; },
    async call(method, args) { calls.push(args); return { ok:true, value:answer(args) }; },
  };
  const run = () => decompileOffThread(model, { ...options, cxxEvidence:{} }, { offThreadFallback:{ symbols:null } });
  setDecompileFallbackClientForTest(client);
  try {
    answer = args => runDecompileFallbackInWorker(args, { getStoredBinary:() => null });
    const out = await run();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].engine, true);
    assert.ok(!('cxxEvidence' in calls[0].opts));
    assert.equal(branches(out), 1700);
    assert.equal(out.wholeFunction, true);

    // Used engine memory never shrinks: one new worker, then the prefix.
    calls.length = 0;
    answer = args => args.allowPrefix ? { pseudocode:'part', engine:'wasm' }
      : { engineRequired:{ domain:'decompile', operation:'wasm_rejected', limit:'memory', reused:true } };
    assert.equal((await run()).pseudocode, 'part');
    assert.deepEqual(calls.map(c => c.allowPrefix), [false, true]);
    assert.equal(client.disposed, 1);

    // A rejection keeps its type and is not repeated on the main thread.
    calls.length = 0;
    answer = () => ({ engineRequired:{ domain:'decompile', operation:'wasm_rejected', limit:null, reused:false } });
    await assert.rejects(run(), { code:'AUTO_WASM_REQUIRED', operation:'wasm_rejected' });
    assert.equal(calls.length, 1);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

test('REG-WINDOW-OVER-256K: consecutive loader starts bound a larger window; guessed starts do not', () => {
  const size = 0x4e9a0n;
  const make = (extra) => new SymbolIndex({
    funcs:BigUint64Array.of(BASE, BASE + size, BASE + size + 0x100n),
    regions:[{ id:'t', vmAddr:BASE, size:0x100000n, exec:true }], ...extra });
  const exact = make({ functionStartsExact:true });
  assert.equal(exact.functionWindowBound(BASE), null, 'the guard of #464 stays');
  assert.equal(exact.largeFunctionWindowBound(BASE), BASE + size);
  assert.equal(exact.functionAt(BASE).end, null, 'the window is not an end');
  assert.equal(exact.largeFunctionWindowBound(BASE + 4n), null);
  assert.equal(exact.largeFunctionWindowBound(BASE + size), null, 'a normal window needs no second rule');
  assert.equal(make({}).largeFunctionWindowBound(BASE), null);
  const split = new SymbolIndex({ funcs:BigUint64Array.of(BASE, BASE + size), functionStartsExact:true,
    regions:[{ id:'a', vmAddr:BASE, size:0x1000n, exec:true }, { id:'b', vmAddr:BASE + size, size:0x1000n, exec:true }] });
  assert.equal(split.largeFunctionWindowBound(BASE), null, 'never across an execution gap');
});

test('REG-DATA-IN-TEXT: a table of constants is named as data, not as an unsupported function', async () => {
  const words = [0x3c4d27cc, 0xf54a4f8f, 0xe8c80468, 0x094a5b80];
  const rows = words.map(word => ['.inst', `0x${word.toString(16)}`, word]);
  assert.equal(entryIsNotCode({ instructions:[{ mnemonic:'.inst' }] }), true);
  assert.equal(entryIsNotCode({ instructions:[{ mnemonic:'add' }, { mnemonic:'b' }, { mnemonic:'.inst' }] }), false);
  const api = query(rows, {});
  const shown = await api.decompile(await api.snapshot(), BASE, { globalDataDisplay:true });
  assert.equal(shown.value, null);
  assert.equal(shown.status.reason, 'arm64-display-data');
  await assert.rejects(api.decompile(await api.snapshot(), BASE, { globalDataDisplay:true, autoWasm:true }),
    { code:'AUTO_WASM_REQUIRED', displayReason:'arm64-display-data' });
  for (const code of ['arm64-display-data', 'arm64-display-limit']) assert.match(reasonText(code), /アセンブリ|Assembly/);
});
