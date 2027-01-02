// The slow JS-fallback half of decompile() runs in the engine worker when the
// WASM fast path declines, so the page keeps painting and Cancel works. The
// worker result must publish exactly what the main-thread call would have.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../../js/blocks.js';
import { decompile, tryDecompileFastPath, decompileJsFallback } from '../../js/decompile.js';
import {
  FALLBACK_STATE_MISSING,
  decompileOffThread,
  isReducedDecompileResult,
  reduceDecompileResultForTransfer,
  setDecompileFallbackClientForTest,
} from '../../js/platform/decompile-rpc.js';
import { irFor } from '../../js/ir.js';
import { createAppAnalysisQueryAdapter } from '../../js/analysis/query/app-adapter.js';
import { AnalysisQueryAPI } from '../../js/analysis/query/api.js';
import { createEngineClient } from '../../js/platform/engine-worker-client.js';
import { SymbolIndex } from '../../js/symbols.js';
import { NoteStore } from '../../js/names.js';
import { DECOMPILE_INTERNAL_FIELDS, DECOMPILE_PUBLIC_FIELDS } from '../../js/analysis/query/app-adapter.js';

const BASE = 0x10000n;

function arm64Model(entries) {
  const raw = entries.map((entry, row) => ({
    row, address: BASE + BigInt(row * 4), mn: entry.mn, ops: entry.ops ?? '', word: entry.word >>> 0,
  }));
  const rowOfAddress = (addr) => raw.find((r) => r.address === BigInt(addr))?.row ?? null;
  const model = buildSemanticModel(raw, {
    startRow: 0, endRow: raw.length - 1, addr: BASE, arch: 'arm64', name: 'sub_10000',
    rowOfAddress, addrOfRow: (row) => raw[row]?.address ?? null, symbolFor: () => null,
  });
  raw.forEach((r, i) => { if (model.instructions?.[i]) model.instructions[i].word = r.word; });
  model.arch = 'arm64';
  model.name = 'sub_10000';
  // Models built by the app's function analysis carry no functions; this
  // fixture helper adds a convenience lookup that would not clone.
  delete model.blockOfRow;
  return model;
}

// Reads callee-saved x19 before writing it: the WASM engine declines and the
// JS decompiler produces the result. The BL target is named by the symbol table.
const fallbackEntries = [
  { mn: 'mov', ops: 'x0, x19', word: 0xAA1303E0 },
  { mn: 'bl', ops: '#0x20000', word: 0x94003FFF },
  { mn: 'ret', ops: '', word: 0xD65F03C0 },
];
// Handled by the WASM engine.
const wasmEntries = [
  { mn: 'add', ops: 'x0, x0, x1', word: 0x8B010000 },
  { mn: 'ret', ops: '', word: 0xD65F03C0 },
];

function symbolTable() {
  const symbols = new SymbolIndex({ addrs: BigUint64Array.of(0x10000n, 0x20000n), names: ['sub_10000', 'callee_fn'] });
  symbols.rename(0x20000n, 'renamed_callee');
  return symbols;
}

function userNotes() {
  const notes = new NoteStore(null, [], { storage: null, windowObj: null, enableSync: false });
  notes.names.set(BASE.toString(), 'my_function');
  notes.comments.set((BASE + 4n).toString(), 'calls the helper');
  return notes;
}

function queryOpts(symbols, notes) {
  // Same shape as the query adapter: symbolFor is the symbol table's nameAt.
  return {
    architectureId: 'arm64',
    name: 'sub_10000',
    addr: BASE,
    symbolFor: (a) => symbols?.nameAt?.(a) ?? null,
    allowGeneralObjcWasm: true,
    ...(notes ? { notes } : {}),
    fileBytes: new Uint8Array([1, 2, 3, 4]),
  };
}

// The query API structured-clones every published value, so that is the
// equality that matters (cyclic graphs and Maps included).
function plain(value) {
  return structuredClone(value);
}

test('decompile() is exactly the fast path followed by the JS fallback', () => {
  const model = arm64Model(fallbackEntries);
  const symbols = symbolTable();
  const fast = tryDecompileFastPath(arm64Model(fallbackEntries), queryOpts(symbols));
  assert.equal(fast.result, null);
  const split = decompileJsFallback(arm64Model(fallbackEntries), queryOpts(symbols), fast.fallbackReason);
  const whole = decompile(model, queryOpts(symbols));
  assert.equal(whole.engine, 'js');
  assert.equal(split.pseudocode, whole.pseudocode);
  assert.equal(split.fallbackReason, whole.fallbackReason);
  assert.ok(tryDecompileFastPath(arm64Model(wasmEntries), queryOpts(symbols)).result, 'WASM path still answers directly');
});

test('real worker: the off-thread JS fallback publishes the same result as the main thread', async () => {
  const client = createEngineClient({ maxWorkers: 1 });
  setDecompileFallbackClientForTest(client);
  try {
    for (const withNotes of [false, true]) {
      const symbols = symbolTable();
      const notes = withNotes ? userNotes() : null;
      const expected = reduceDecompileResultForTransfer(
        (await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols, notes), {})));
      assert.equal(expected.engine, 'js');
      assert.match(expected.pseudocode, /renamed_callee/);

      const offThread = await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols, notes), {
        offThreadFallback: { symbols },
      });
      assert.equal(Object.hasOwn(offThread, 'ir'), false, 'computed and reduced in the worker');
      assert.deepEqual(plain(offThread), plain(expected), `withNotes=${withNotes}`);
      if (withNotes) assert.match(offThread.pseudocode, /my_function/);
    }
    // Second call reuses the symbol table already in the worker; a rename
    // changes its generation and is sent again.
    const symbols = symbolTable();
    await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    symbols.rename(0x20000n, 'second_name');
    const again = await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    assert.match(again.pseudocode, /second_name/);
  } finally {
    setDecompileFallbackClientForTest(null);
    await client.dispose();
  }
});

test('REG-QUERY-WORKER-NAMES: the adapter fallback resolves calls identically in a real worker', async () => {
  const client = createEngineClient({ maxWorkers: 1 });
  const call = client.call;
  const replies = [];
  client.call = async (method, args, options) => {
    const reply = await call(method, args, options);
    if (method === 'decompile.fallback') replies.push({ opts:args.opts, reply });
    return reply;
  };
  setDecompileFallbackClientForTest(client);
  const previous = globalThis.__HEX_DECOMPILE_OFFTHREAD__;
  try {
    const versioned = 'Buffer_at_10000_A_B___size@GLIBC_2.17';
    for (const [original, alias, recovered, expected] of [
      [versioned, 'bogus@GLIBC_2.17', null, /\bsub_20000\(/],
      [versioned, null, null, /\balias_at_20000_Buffer_at_10000_A_B___size_GLIBC_2_17\(/],
      ['_objc_msgSend$object_at_ab_x:', null, null, /\[x19 object_at_ab_x:a1\]/],
      ['original_fn', 'return', 'recovered_fn', /\brecovered_fn\(/],
      ['original_fn', 'return', null, /\boriginal_fn\(/],
    ]) {
      const symbols = new SymbolIndex({ addrs: BigUint64Array.of(BASE, 0x20000n), names: ['sub_10000', original] });
      const notes = new NoteStore(null, [], { memoryOnly:true });
      if (alias) {
        symbols.rename(0x20000n, alias);
        notes.names.set(String(0x20000n), alias);
      }
      if (recovered) symbols.setRecoveredFunctionNames(new Map([[0x20000n, recovered]]));
      const run = () => createAppAnalysisQueryAdapter({
        symbols, notes,
        async analyzeFunction() {
          return { model:arm64Model(fallbackEntries), startAddress:BASE, completeness:{ complete:true } };
        },
      }).decompile(null, BASE);
      globalThis.__HEX_DECOMPILE_OFFTHREAD__ = false;
      const main = await run();
      assert.match(main.value.pseudocode, expected);
      globalThis.__HEX_DECOMPILE_OFFTHREAD__ = true;
      const worker = await run();
      assert.equal(replies.length, 1, 'the eligible query used the worker');
      const { opts, reply } = replies.pop();
      assert.equal(opts.primaryNameLimitForCalls, true);
      assert.equal(reply.ok, true);
      assert.equal(reply.value.pseudocode, main.value.pseudocode);
      assert.deepEqual(plain(worker), plain(main));
      if (alias && !recovered) {
        // A custom lookup cannot be reconstructed from the worker's arrays.
        symbols.originalExact = () => ({ name:'custom_original' });
        assert.match((await run()).value.pseudocode, /\bcustom_original\(/);
        delete symbols.originalExact;
        symbols.recoveredNames.get = () => 'custom_recovered';
        assert.match((await run()).value.pseudocode, /\bcustom_recovered\(/);
        assert.equal(replies.length, 0);
      }
    }
  } finally {
    if (previous === undefined) delete globalThis.__HEX_DECOMPILE_OFFTHREAD__;
    else globalThis.__HEX_DECOMPILE_OFFTHREAD__ = previous;
    setDecompileFallbackClientForTest(null);
    await client.dispose();
  }
});

function observeFallbackRequests(t) {
  const client = createEngineClient({ maxWorkers: 1 });
  const call = client.call;
  const requests = [];
  client.call = (method, args, options) => {
    if (method === 'decompile.fallback') requests.push(method);
    return call(method, args, options);
  };
  setDecompileFallbackClientForTest(client);
  t.after(async () => {
    setDecompileFallbackClientForTest(null);
    await client.dispose();
  });
  return requests;
}

test('REG-WORKER-NOTE-MAPS: custom NoteStore lookups stay on the caller and retain the return type', async t => {
  const requests = observeFallbackRequests(t);
  const symbols = symbolTable();
  for (const field of ['types', 'vars', 'comments']) {
    const notes = userNotes();
    notes[field].get = key => key === String(BASE) + ':ret' ? 'custom_return_t' : null;
    const result = await createAppAnalysisQueryAdapter({
      symbols, notes,
      async analyzeFunction() {
        return { model:arm64Model(fallbackEntries), startAddress:BASE, completeness:{ complete:true } };
      },
    }).decompile(null, BASE);
    if (field === 'types') assert.match(result.value.pseudocode, /custom_return_t my_function\(void\)/);
    assert.equal(requests.length, 0, field);
  }
});

test('REG-WORKER-IMP-NOTES: a renamed IMP keeps its filtered renderer notes and original call context on the caller', async t => {
  const requests = observeFallbackRequests(t);
  const name = '-[Bag last]';
  const alias = 'bogus@GLIBC_2.17';
  const symbols = new SymbolIndex({ addrs:BigUint64Array.of(BASE, 0x20000n), names:[name, 'helper'] });
  symbols.rename(BASE, alias);
  const notes = new NoteStore(null, [], { memoryOnly:true });
  notes.setName(BASE, alias, { save:false });
  notes.setComment(BASE + 4n, 'saved comment', { save:false });
  notes.setVarName(BASE, 'a1', 'receiver_note', { save:false });
  const entries = [
    { mn:'ptrue', ops:'p0.b', word:0x2518e3e0 },
    fallbackEntries[0],
    { mn:'bl', ops:'#0x10000', word:0x97fffffe },
    fallbackEntries[2],
  ];
  const result = await createAppAnalysisQueryAdapter({
    symbols, notes,
    store:{ get:k => k === 'architecture' ? 'arm64' : null },
    objcRuntime:{ methodsByIMP:new Map([[String(BASE), [{ imp:BASE, selector:'last', types:'@16@0:8',
      raw:{ name, implementationProven:true } }]]]) },
    backend:{ gen:1, formatId:'macho', platformInfo:{ capability:{ architecture:'arm64' } } },
    async analyzeFunction() {
      return { model:arm64Model(entries), startAddress:BASE, completeness:{ complete:true } };
    },
  }).decompile(null, BASE, { globalDataDisplay:true });
  assert.match(result.value.pseudocode, /Bag_last\(x19\)/);
  assert.match(result.value.pseudocode, /display name: bogus@GLIBC_2\.17/);
  assert.equal(requests.length, 0, 'do not dispatch an incomplete snapshot and retry on the caller');
});

function fakeClient(handler) {
  const calls = [];
  return {
    calls,
    disposed: 0,
    async dispose() { this.disposed++; this.isDisposed = true; },
    generation: 1,
    isDisposed: false,
    async initWasm() { return { ok: true, value: { compiled: true } }; },
    async loadBinary() { return { ok: true, value: {} }; },
    async releaseBinary() { return { ok: true, value: {} }; },
    async call(method, args, options) {
      calls.push({ method, args, options });
      return handler(method, args, options);
    },
  };
}

test('the JS fallback is sent to the worker; the WASM fast path stays on the calling thread', async () => {
  const client = fakeClient(async () => ({ ok: true, value: { pseudocode: 'FROM_WORKER', engine: 'js' } }));
  setDecompileFallbackClientForTest(client);
  try {
    const symbols = symbolTable();
    const fromWorker = await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    assert.equal(fromWorker.pseudocode, 'FROM_WORKER');
    assert.equal(client.calls.length, 1);
    const [{ method, args, options }] = client.calls;
    assert.equal(method, 'decompile.fallback');
    assert.equal(options.signal, null);
    assert.equal(typeof args.opts.symbolFor, 'undefined', 'functions are rebuilt in the worker, never cloned');
    assert.deepEqual(args.keyOrder, Object.keys(queryOpts(symbols)));
    assert.ok(args.symbols.data.renames instanceof Map);

    const wasm = await decompileOffThread(arm64Model(wasmEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    assert.equal(wasm.engine, 'wasm');
    assert.equal(client.calls.length, 1, 'no worker round trip for the fast path');
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

test('Cancel during an off-thread fallback rejects at once and stops the busy worker', async () => {
  let release;
  const client = fakeClient((_m, _a, { signal }) => new Promise((resolve) => {
    release = resolve;
    signal.addEventListener('abort', () => resolve({ ok: false, error: { code: 'aborted', reason: signal.reason } }), { once: true });
  }));
  setDecompileFallbackClientForTest(client);
  try {
    const ac = new AbortController();
    const symbols = symbolTable();
    const pending = decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { signal: ac.signal, offThreadFallback: { symbols } });
    await new Promise((r) => setImmediate(r));
    assert.equal(client.calls.length, 1);
    ac.abort('user-cancelled');
    await assert.rejects(pending, (err) => err.name === 'AbortError');
    assert.equal(client.disposed, 1, 'the worker still running the abandoned decompile is terminated');
    release?.({ ok: true, value: {} });
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

test('worker failure, opt-out and unclonable inputs run the unchanged main-thread fallback', async () => {
  const symbols = symbolTable();
  const expected = decompile(arm64Model(fallbackEntries), queryOpts(symbols)).pseudocode;

  const failing = fakeClient(async () => ({ ok: false, error: { code: 'internal', message: 'DataCloneError' } }));
  setDecompileFallbackClientForTest(failing);
  try {
    const out = await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    assert.equal(out.pseudocode, expected);
    assert.equal(failing.calls.length, 1);

    const unused = fakeClient(async () => assert.fail('must not reach the worker'));
    setDecompileFallbackClientForTest(unused);
    const withReader = { ...queryOpts(symbols), readBytes: () => null };
    assert.equal((await decompileOffThread(arm64Model(fallbackEntries), withReader, { offThreadFallback: { symbols } })).engine, 'js');
    const foreignSymbols = { nameAt: () => 'x' };
    await decompileOffThread(arm64Model(fallbackEntries), queryOpts(foreignSymbols), { offThreadFallback: { symbols: foreignSymbols } });
    globalThis.__HEX_DECOMPILE_OFFTHREAD__ = false;
    try {
      assert.equal((await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } })).pseudocode, expected);
    } finally {
      delete globalThis.__HEX_DECOMPILE_OFFTHREAD__;
    }
    assert.equal(unused.calls.length, 0);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

test('a lost worker state is retried by its error code, not by message text', async () => {
  const symbols = symbolTable();
  const expected = decompile(arm64Model(fallbackEntries), queryOpts(symbols)).pseudocode;
  // The code decides even when the message says something else.
  let first = true;
  const coded = fakeClient(async (method, args) => {
    if (first) {
      first = false;
      return { ok: false, error: { code: 'internal', causeCode: FALLBACK_STATE_MISSING, message: 'Error: worker restarted' } };
    }
    return { ok: true, value: { pseudocode: `worker:${args.symbols?.data ? 'resent' : 'cached'}`, engine: 'js' } };
  });
  setDecompileFallbackClientForTest(coded);
  try {
    const out = await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    assert.equal(out.pseudocode, 'worker:resent', 'retried in the worker with the symbols sent again');
    assert.equal(coded.calls.length, 2);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
  // Message text alone is not a retry signal: one call, then the main thread.
  const textOnly = fakeClient(async () => ({ ok: false, error: { code: 'internal', message: 'decompile-fallback-state-missing' } }));
  setDecompileFallbackClientForTest(textOnly);
  try {
    const out = await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    assert.equal(out.pseudocode, expected);
    assert.equal(textOnly.calls.length, 1);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

test('real worker: a symbol table the worker lacks is resent through the RPC error code', async () => {
  const real = createEngineClient({ maxWorkers: 1 });
  let stripped = 0;
  // The main thread believes the worker already holds this table: the first
  // call goes without it, as after a lost worker-side cache.
  const client = new Proxy(real, {
    get(target, prop) {
      if (prop === 'call') {
        return (method, args, options) => {
          if (method === 'decompile.fallback' && stripped === 0 && args?.symbols?.data) {
            stripped++;
            return target.call(method, { ...args, symbols: { ...args.symbols, data: null } }, options);
          }
          return target.call(method, args, options);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  setDecompileFallbackClientForTest(client);
  try {
    const symbols = symbolTable();
    const out = await decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    assert.equal(stripped, 1);
    assert.equal(Object.hasOwn(out, 'ir'), false, 'the retry ran in the worker');
    assert.match(out.pseudocode, /renamed_callee/);
  } finally {
    setDecompileFallbackClientForTest(null);
    await real.dispose();
  }
});

test('the transferred result keeps every field the adapter publishes and drops only internal ones', () => {
  const out = {
    pseudocode: 'int f(void);', lines: [{ text: 'x' }], completeness: 'partial', lossReasons: ['a'],
    status: { completeness: 'partial' }, truncated: false, someNewField: 1,
    ir: { huge: true }, sourceMap: [1], ctx: { unknownInstructions: 2, rowOfAddress: () => 0 },
    engine: 'js', fallbackReason: 'wasm_rejected', loss_flags: 0, reasons: [],
  };
  const reduced = reduceDecompileResultForTransfer(out);
  for (const key of Object.keys(out)) {
    if (DECOMPILE_PUBLIC_FIELDS.includes(key) || !DECOMPILE_INTERNAL_FIELDS.includes(key)) {
      assert.equal(reduced[key], out[key], key);
    }
  }
  assert.equal(reduced.ir, undefined);
  assert.equal(reduced.sourceMap, undefined);
  assert.deepEqual(reduced.ctx, { unknownInstructions: 2 });
  assert.equal(reduced.engine, 'js');
  structuredClone(reduced);
});

test('an idle fallback worker is released; a request in flight keeps it', async () => {
  let release;
  const client = fakeClient(() => new Promise((resolve) => { release = resolve; }));
  setDecompileFallbackClientForTest(client, { idleReleaseMs: 20 });
  try {
    const symbols = symbolTable();
    const pending = decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(client.disposed, 0, 'not released while a decompile is in flight');
    release({ ok: true, value: { pseudocode: 'x', engine: 'js' } });
    assert.equal((await pending).pseudocode, 'x');
    assert.equal(client.disposed, 0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(client.disposed, 1, 'released after the idle period');
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

// REG-DECOMPILE-OFFTHREAD-IDENTITY: for an arm64 C++ candidate the adapter
// passes `ir` (a projection recognised by identity) and `cxxEvidence`
// (WeakSet-branded); a structured clone in the worker drops what makes them
// evidence, so the worker printed `*(uint32_t *)(a1 + 20)` where the main
// thread prints `this->field_0x14`. Such calls must never reach the worker.
test('identity-bearing options stay on the main thread and publish the main-thread result', async () => {
  const unused = fakeClient(async () => assert.fail('must not reach the worker'));
  setDecompileFallbackClientForTest(unused);
  try {
    const symbols = symbolTable();
    const base = queryOpts(symbols);
    const projection = irFor(arm64Model(fallbackEntries), { architectureId: 'arm64', symbolFor: base.symbolFor });
    const variants = {
      ir: { ...base, ir: projection },
      cxxEvidence: { ...base, cxxEvidence: { receiver: { offset: 0 } } },
      abiAdapter: { ...base, abiAdapter: { id: 'aapcs64' } },
      unknownKey: { ...base, someFutureOption: { a: 1 } },
      frozenValue: { ...base, functionPrototype: Object.freeze({ returnType: 'int', params: [] }) },
      classInstance: { ...base, sections: new (class SectionTable { constructor() { this.text = { name: '.text' }; } })() },
    };
    for (const [label, opts] of Object.entries(variants)) {
      const expected = decompile(arm64Model(fallbackEntries), opts);
      const out = await decompileOffThread(arm64Model(fallbackEntries), opts, { offThreadFallback: { symbols } });
      assert.equal(out.pseudocode, expected.pseudocode, label);
      assert.equal(isReducedDecompileResult(out), false, `${label}: full main-thread result`);
      assert.equal(Object.hasOwn(out, 'ir'), true, `${label}: internals kept`);
    }
    assert.equal(unused.calls.length, 0);

    // Negative control: the plain-data shape the adapter uses still goes off-thread.
    const used = fakeClient(async () => ({ ok: true, value: { pseudocode: 'FROM_WORKER', engine: 'js' } }));
    setDecompileFallbackClientForTest(used);
    const plainOpts = {
      ...base,
      sections: [{ name: '.text', vmAddr: BASE, size: 0x100n }],
      functionPrototype: { returnType: 'int', params: [] },
      dwarfTypes: new Map(),
      returnsValue: true,
    };
    const off = await decompileOffThread(arm64Model(fallbackEntries), plainOpts, { offThreadFallback: { symbols } });
    assert.equal(off.pseudocode, 'FROM_WORKER');
    assert.equal(isReducedDecompileResult(off), true);
    assert.equal(used.calls.length, 1);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

// A worker that runs one request at a time, like the real engine worker: a
// call is executed only after the previous one finished, and reads the file
// by id at that point.
function sequentialClient({ onRun } = {}) {
  const loaded = new Map();
  const queue = [];
  let running = false;
  const client = {
    calls: [], loads: [], releases: [], disposed: 0, generation: 1, isDisposed: false,
    loaded,
    async dispose() { this.disposed++; this.isDisposed = true; for (const q of queue.splice(0)) q.resolve({ ok: false, error: { code: 'disposed' } }); },
    async initWasm() { return { ok: true }; },
    async loadBinary(id, bytes) {
      client.loads.push(id);
      await new Promise((r) => setImmediate(r));
      loaded.set(id, bytes);
      return { ok: true };
    },
    async releaseBinary(id) { client.releases.push(id); loaded.delete(id); return { ok: true }; },
    call(method, args, { signal } = {}) {
      client.calls.push(args);
      return new Promise((resolve) => {
        const job = { args, resolve, signal };
        signal?.addEventListener('abort', () => {
          const at = queue.indexOf(job);
          if (at >= 0) queue.splice(at, 1);
          resolve({ ok: false, error: { code: 'aborted', reason: signal.reason } });
        }, { once: true });
        queue.push(job);
        pump();
      });
    },
  };
  function pump() {
    if (running || !queue.length) return;
    running = true;
    const job = queue[0];
    setImmediate(async () => {
      await onRun?.(job);
      queue.shift();
      running = false;
      if (job.args.fileBytesId != null && !loaded.has(job.args.fileBytesId)) {
        job.resolve({ ok: false, error: { code: 'internal', causeCode: FALLBACK_STATE_MISSING, message: 'decompile-fallback-state-missing' } });
      } else {
        job.resolve({ ok: true, value: { pseudocode: `ran:${loaded.get(job.args.fileBytesId)?.[0] ?? '-'}`, engine: 'js' } });
      }
      pump();
    });
  }
  return client;
}

test('concurrent fallbacks share one load of the file and never release a file in use', async () => {
  const client = sequentialClient();
  setDecompileFallbackClientForTest(client);
  try {
    const symbols = symbolTable();
    const bytesA = new Uint8Array([0xA]);
    const optsA = { ...queryOpts(symbols), fileBytes: bytesA };
    const [one, two] = await Promise.all([
      decompileOffThread(arm64Model(fallbackEntries), optsA, { offThreadFallback: { symbols } }),
      decompileOffThread(arm64Model(fallbackEntries), optsA, { offThreadFallback: { symbols } }),
    ]);
    assert.equal(one.pseudocode, 'ran:10');
    assert.equal(two.pseudocode, 'ran:10');
    assert.equal(client.loads.length, 1, 'one load for two concurrent first fallbacks');

    // A patch between two calls gives the second other bytes: both still run
    // in the worker, each with its own file.
    const bytesB = new Uint8Array([0xB]);
    const optsB = { ...queryOpts(symbols), fileBytes: bytesB };
    const [a, b] = await Promise.all([
      decompileOffThread(arm64Model(fallbackEntries), optsA, { offThreadFallback: { symbols } }),
      decompileOffThread(arm64Model(fallbackEntries), optsB, { offThreadFallback: { symbols } }),
    ]);
    assert.equal(a.pseudocode, 'ran:10');
    assert.equal(b.pseudocode, 'ran:11');
    assert.equal(client.calls.length, 4, 'no retries');
    // Once idle, loading yet another file drops the idle copies.
    const bytesC = new Uint8Array([0xC]);
    await decompileOffThread(arm64Model(fallbackEntries), { ...queryOpts(symbols), fileBytes: bytesC }, { offThreadFallback: { symbols } });
    assert.equal(client.loaded.size, 1, 'only the file in use stays in the worker');
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

test('Cancel of a queued fallback leaves the running one alone', async () => {
  let finishFirst;
  const firstGate = new Promise((r) => { finishFirst = r; });
  const client = sequentialClient({ onRun: (job) => (job.args === client.calls[0] ? firstGate : null) });
  setDecompileFallbackClientForTest(client);
  const tick = () => new Promise((r) => setImmediate(r));
  try {
    const symbols = symbolTable();
    const first = decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback: { symbols } });
    const ac = new AbortController();
    const second = decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { signal: ac.signal, offThreadFallback: { symbols } });
    for (let i = 0; i < 5 && client.calls.length < 2; i++) await tick();
    assert.equal(client.calls.length, 2, 'the second call waits behind the running first one');
    ac.abort('route-change');
    await assert.rejects(second, (err) => err.name === 'AbortError');
    assert.equal(client.disposed, 0, 'the worker running the other decompile is not terminated');
    finishFirst();
    assert.equal((await first).pseudocode, 'ran:1');
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

// REG-TU-REDUCED-PRODUCER
test('a translation unit never reuses a reduced off-thread result as its producer', async () => {
  const worker = fakeClient(async () => ({ ok: true, value: { pseudocode: 'int FROM_WORKER(void) { return 0; }', engine: 'js', completeness: 'complete' } }));
  setDecompileFallbackClientForTest(worker);
  try {
    const symbols = symbolTable();
    // A cached decompiler that must be rebuilt (a rename exists), so both
    // queries go through the rebuild cache keyed by it.
    const cachedDecompiler = { pseudocode: 'int cached(void);', name: 'sub_10000', objcSyntax: 'c' };
    const app = {
      symbols,
      backend: { gen: 1, binaryId: `bin_sha256_${'a'.repeat(64)}`, formatId: 'elf', platformInfo: { capability: { architecture: 'arm64' } } },
      async analyzeFunction() {
        return { model: arm64Model(fallbackEntries), startAddress: BASE, decompiler: cachedDecompiler, completeness: { complete: true } };
      },
    };
    const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
    const snapshot = await api.snapshot();
    const dec = await api.decompile(snapshot, BASE, { objcSyntax: 'c' });
    assert.match(dec.value.pseudocode, /FROM_WORKER/, 'the decompile query was answered by the worker');
    const tu = await api.translationUnit(snapshot, [BASE], { objcSyntax: 'c' });
    assert.doesNotMatch(tu.value.source, /FROM_WORKER/, 'the packager rebuilt a full producer');
    assert.match(tu.value.source, /renamed_callee/);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

test('#10194 ERR-R5-001: a rejected worker initialization can be retried', async () => {
  const client = fakeClient(async () => ({ ok:true, value:{ pseudocode:'RETRIED', engine:'js' } }));
  let count = 0;
  client.initWasm = async () => {
    if (++count === 1) throw new Error('init failed');
    return { ok:true };
  };
  setDecompileFallbackClientForTest(client);
  try {
    const symbols = symbolTable();
    const run = () => decompileOffThread(arm64Model(fallbackEntries), queryOpts(symbols), { offThreadFallback:{ symbols } });
    await run();
    assert.equal((await run()).pseudocode, 'RETRIED');
    assert.equal(count, 2);
  } finally {
    setDecompileFallbackClientForTest(null);
  }
});

// REG-ARM64-STRICT-CACHE: manual type overlays cannot certify automatic output.
function productQuery(model, state = {}) {
  return createAppAnalysisQueryAdapter({
    engineOnly:true, store:{ get:key => key === 'architecture' ? 'arm64' : null },
    symbols:symbolTable(),
    backend:{gen:1, binaryId:'bin_sha256_' + 'a'.repeat(64), formatId:'elf',
      platformInfo:{ capability:{ architecture:'arm64' } }},
    analyzeFunction:async () => ({ model, startAddress:BASE, completeness:{complete:true} }),
    ...state,
  });
}

test('manual ARM64 overlays never satisfy an automatic request', async () => {
  const notes = new NoteStore(null, [], {memoryOnly:true});
  notes.types.set(BASE + ':ret', 'double');
  const api = productQuery(arm64Model(wasmEntries), {notes});
  const auto = () => api.decompile(null, BASE, {globalDataDisplay:true, autoWasm:true});
  const rejection = {code:'AUTO_WASM_REQUIRED', operation:'wasm_rejected'};
  await assert.rejects(auto(), rejection);
  const manual = await api.decompile(null, BASE, {globalDataDisplay:true, simpleDecompiler:true});
  assert.match(manual.value.pseudocode, /double sub_10000\(/);
  await assert.rejects(auto(), rejection);
});

function rejectedModel() {
  return arm64Model([0xffffffff, 0xfffffffe, 0xfffffffd, 0xd65f03c0]
    .map((word,i) => ({word, mn:i === 3 ? 'ret' : 'udf'})));
}

test('product translation units reject stale JS bodies', async () => {
  const decompiler = {name:'sub_10000', engine:'js', objcSyntax:'c',
    pseudocode:'int sub_10000(void) { return 434343; }'};
  const api = productQuery(rejectedModel(), {
    symbols:{gen:1, nameAt:() => 'sub_10000'},
    analyzeFunction:async () => ({model:rejectedModel(), startAddress:BASE, decompiler, completeness:{complete:true}}),
  });
  await assert.rejects(api.translationUnit(null, [BASE], {autoWasm:true}),
    {code:'AUTO_WASM_REQUIRED', operation:'wasm_rejected'});
  const manual = await api.translationUnit(null, [BASE]);
  assert.equal(manual.status.reason, 'arm64-display-rejected');
  assert.equal(manual.value, null);
});

test('#10308 strict TU never accepts a presentation-only canonical cache', async () => {
  const {decorateFunctionAnalysisForUi} = await import('../../js/ui/function-analysis-presentation.js');
  const model = rejectedModel();
  const cache = {name:'sub_10000', engine:'js', completeness:'complete', wasmAccelerated:true,
    pseudocode:'int sub_10000(void) { return 434343; }'};
  const decorated = decorateFunctionAnalysisForUi({architectureId:'arm64',
    pipeline:{legacyV1:{...model, blocks:model.basicBlocks}}, decompiler:cache,
    startAddress:BASE, completeness:{complete:true}});
  // Same instructions, with a stale UI projection and a deliberately forged
  // engine flag. The cache remains usable for non-strict presentation.
  assert.equal(decompile(decorated.model).engine,'canonical');
  const api = productQuery(decorated.model,{analyzeFunction:async()=>decorated});
  await assert.rejects(api.translationUnit(null,[BASE],{autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
  const manual = await api.translationUnit(null,[BASE]);
  assert.equal(manual.value,null);
  assert.equal(manual.status.reason,'arm64-display-rejected');
  // A valid native request must independently run the engine, not reject every
  // UI model. Even an identical bogus cached return cannot supply the result.
  const good = arm64Model(wasmEntries);
  const ok = decorateFunctionAnalysisForUi({architectureId:'arm64',
    pipeline:{legacyV1:{...good, blocks:good.basicBlocks}}, decompiler:cache,
    startAddress:BASE, completeness:{complete:true}});
  const recovered = await productQuery(ok.model,{analyzeFunction:async()=>ok})
    .translationUnit(null,[BASE],{autoWasm:true});
  assert.match(recovered.value.source,/return/);
  assert.doesNotMatch(recovered.value.source,/434343|__builtin_trap/);
});

// REG-WORKER-NAME-SNAPSHOT-CANCEL (#10308): a selected-name callback can
// retire the query synchronously. Don't keep reading the replaced symbol
// owner, acquire the worker, or dispatch after its cancellation.
test('REG-WORKER-NAME-SNAPSHOT-CANCEL: a retired query stops resolving names before RPC', async () => {
  const model = arm64Model([
    { mn:'bl', ops:'#0x11000', word:0x94000400 },
    { mn:'bl', ops:'#0x12004', word:0x94000800 },
    { mn:'ret', word:0xd65f03c0 },
  ]);
  for (const retireAt of [1, 2, 0]) {
    const controller = new AbortController();
    const reads = [], dispatched = [];
    const client = {
      async call(method, args, options) {
        dispatched.push({method, names:args.directNames});
        if (options.signal?.aborted) {
          return {ok:false, error:{code:'aborted', reason:options.signal.reason}};
        }
        return {ok:true, value:{result:{pseudocode:'numeric', engine:'wasm'}}};
      },
    };
    const pending = decompileOffThread(model, {
      addr:BASE, primaryNameLimitForCalls:true, fileBytes:new Uint8Array(8),
      symbolFor(addr) {
        reads.push(addr);
        if (reads.length === retireAt) controller.abort('replaced file');
        return 'numeric_sample';
      },
    }, {client, signal:controller.signal});
    if (retireAt) {
      await assert.rejects(pending, {name:'AbortError', reason:'replaced file'});
      assert.equal(reads.length, retireAt);
      assert.equal(dispatched.length, 0);
    } else {
      await pending;
      assert.equal(reads.length, 2);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].method, 'decompile');
      assert.deepEqual([...dispatched[0].names.keys()], reads);
    }
  }
});

test('an ARM64 worker rejection keeps the same cause and display reason', async () => {
  const {setMainThreadWasmGuard, disposeSharedEngineClient} = await import('../../js/platform/engine-worker-client.js');
  try {
    for (const worker of [false, true]) {
      setMainThreadWasmGuard(worker);
      const api = productQuery(rejectedModel());
      await assert.rejects(api.decompile(null, BASE, {autoWasm:true, globalDataDisplay:true}),
        {code:'AUTO_WASM_REQUIRED', domain:'decompile', operation:'wasm_rejected', displayReason:'arm64-display-rejected'});
    }
  } finally {
    setMainThreadWasmGuard(false);
    await disposeSharedEngineClient();
  }
});

test('explicit worker fallback and legacy display settings respect the product engine', async () => {
  const { arm64DisplayOptions, arm64CodeBreaks } = await import('../../js/decompile.js');
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => decompileJsFallback(arm64Model(wasmEntries), {engineOnly:true}),
      {code:'AUTO_WASM_REQUIRED', domain:'decompile'});
    for (const arch of ['arm64', 'aarch64', 'arm64e']) {
      const opts = arm64DisplayOptions({engineOnly:true, store:{get:() => arch}});
      assert.equal(opts.autoWasm, true);
      assert.throws(() => decompile(arm64Model(wasmEntries), opts), {code:'AUTO_WASM_REQUIRED'});
    }
    assert.deepEqual(arm64CodeBreaks([], BASE), []);
    assert.throws(() => arm64CodeBreaks([0xd65f03c0], BASE), {domain:'code_breaks'});
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('#10308 strict TU keeps C++ symbol evidence but does not send a JS IR to the native producer', async () => {
  // Identical two instructions for int Local::read() and the plain C control.
  const entries = [{mn:'ldr',ops:'w0, [x0, #16]',word:0xb9401000},{mn:'ret',word:0xd65f03c0}];
  for (const name of ['plain_numeric','_ZNK5Local4readEv']) {
    const symbols = new SymbolIndex({addrs:BigUint64Array.of(BASE,BASE+16n),
      names:[name, '_ZN5LocalC1Ev'], funcs:[BASE,BASE+16n]});
    const app = {symbols, backend:{gen:1,binaryId:'bin_sha256_'+'a'.repeat(64),formatId:'elf',readAt: async()=>({found:false}),
      platformInfo:{capability:{architecture:'arm64'}}}, store:{get:k => k === 'architecture' ? 'arm64' : null},
      async analyzeFunction(){return {model:arm64Model(entries),startAddress:BASE,completeness:{complete:true}};}};
    const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
    const {getFallbackCounts, getWasmCallCount} = await import('../../js/core/wasm-telemetry.js');
    const fallback = () => getFallbackCounts()['decompile_result:js'] || 0;
    const jsBefore = fallback(), wasmBefore = getWasmCallCount('decompile_result_wasm');
    const result = await api.translationUnit(await api.snapshot(),[BASE],{autoWasm:true});
    assert.equal(fallback(),jsBefore,name);
    assert.ok(getWasmCallCount('decompile_result_wasm') > wasmBefore,name);
    assert.equal(result.status.completeness,'complete',name);
    assert.equal(result.value.functions[0].syntaxOnly,false,name);
    assert.doesNotMatch(result.value.source,/__builtin_trap/);
    if (name !== 'plain_numeric') {
      // Keep receiver evidence on the native display route, but never require
      // an unavailable C class declaration to compile an ordinary word load.
      const shown = await api.decompile(await api.snapshot(),BASE,
        {autoWasm:true,globalDataDisplay:true,awaitCxxIndex:true});
      assert.match(shown.value.pseudocode,/Local\s*\*\s*this\b/);
      assert.match(shown.value.pseudocode,/this->field_0x10\b/);
      assert.doesNotMatch(result.value.functions[0].originalPseudocode,/Local\s*\*/);
      assert.equal(fallback(),jsBefore,name);
    }
    assert.equal(result.value.functions.length,1,name);
    assert.match(result.value.functions[0].originalPseudocode,/return\b/,name);
  }
});

test('REG-ARM64-GLOBAL-ABORT: cancelling a Q load stops at the first section read', () => {
  const model = arm64Model([
    { mn:'adrp', ops:'x8, #0x3000', word:0xf0ffff88 },
    { mn:'ldr', ops:'q1, [x8, #384]', word:0x3dc06101 },
    { mn:'fmov', ops:'x0, d1', word:0x9e660020 },
    { mn:'ret', word:0xd65f03c0 },
  ]);
  const controller = new AbortController();
  const reads = [];
  assert.throws(() => decompile(model, {
    autoWasm:true, engineOnly:true, signal:controller.signal,
    sections:[{address:0x3000n, size:16}, {address:0x3010n, size:496}],
    readBytes(address, length) {
      reads.push(address);
      controller.abort();
      return new Uint8Array(length);
    },
  }), {name:'AbortError'});
  assert.deepEqual(reads, [0x3000n]);
});
