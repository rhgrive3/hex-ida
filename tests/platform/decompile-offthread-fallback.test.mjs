// The slow JS-fallback half of decompile() runs in the engine worker when the
// WASM fast path declines, so the page keeps painting and Cancel works. The
// worker result must publish exactly what the main-thread call would have.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildSemanticModel } from '../../js/blocks.js';
import { decompile, tryDecompileFastPath, decompileJsFallback } from '../../js/decompile.js';
import {
  decompileOffThread,
  reduceDecompileResultForTransfer,
  setDecompileFallbackClientForTest,
} from '../../js/platform/decompile-rpc.js';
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
