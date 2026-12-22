import test from 'node:test';
import assert from 'node:assert/strict';
import { linkWasmStructuralHints, extractCallGraphFromProgram } from '../js/analysis/wasm-suite.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

test('ADRP survives a batch boundary, uses innermost matching interval and is killed by a branch', () => {
  const textVa = 0x10000n, chunk = 131072;
  const words = new Uint32Array(chunk + 16);
  const page = (textVa + BigInt((chunk - 1) * 4)) & ~4095n;
  words.set([0x90000008, 0x91048100, 0x14000000, 0x91040100], chunk - 1);
  const opts = {
    codeBytes: new Uint8Array(words.buffer), textVa,
    functions: [{ start: textVa, end: textVa + BigInt(words.byteLength) }],
    constTables: [{ va: page, byteLen: 512, kind: 1 }, { va: page + 0x120n, byteLen: 8, kind: 2 }],
  };
  const before = getWasmCallCount('auto_const_refs');
  const ref = linkWasmStructuralHints({ ...opts, engine: 'js' });
  assert.equal(getWasmCallCount('auto_const_refs'), before);
  const result = linkWasmStructuralHints(opts);
  assert.deepEqual(result, ref);
  assert.equal(getWasmCallCount('auto_const_refs'), before + 2);
  assert.equal(result.stats.constTableLinks, 1);
  assert.equal(result.byFunction['0x10000'].constTableRefs[0].tableVa, page + 0x120n);
  assert.equal(linkWasmStructuralHints({ ...opts, maxInsns: chunk }).stats.constTableLinks, 0);
});

function compare(funcs, from, to, kinds, ends, batches = 1) {
  let resolutions = 0;
  const symbols = {
    funcs, functionCount: funcs.length, funcEnds: ends,
    _functionEnd(i) { resolutions++; return ends[i]; },
  };
  const program = {
    symbols, calleesOf: () => [], _regionBounds: [{ vmAddr: funcs[0], vmEnd: funcs.at(-1) + 64n }],
    callFrom: from, callTo: to, callKind: kinds,
  };
  const before = getWasmCallCount('auto_merge_calls');
  const ref = extractCallGraphFromProgram(program, symbols, { engine: 'js' });
  assert.equal(getWasmCallCount('auto_merge_calls'), before);
  resolutions = 0;
  const actual = extractCallGraphFromProgram(program, symbols);
  assert.deepEqual(actual, ref);
  assert.equal(getWasmCallCount('auto_merge_calls'), before + batches);
  if (ends) assert.equal(resolutions, funcs.length);
  return actual;
}

test('REG-AUTO-CALL-MERGE overlapping ranges keep full-width addresses and stable proven targets', () => {
  const a = 0xfedcba9876540000n, b = a + 16n, c = b + 16n;
  const graph = compare(BigUint64Array.of(a, b, c), BigUint64Array.of(a, b, b, b, c),
    BigUint64Array.of(b, b, a, c, c), Uint8Array.of(0, 1, 2, 7, 0), [c, c, c + 16n]);
  assert.deepEqual([...graph.edgeSrc], [0, 0, 1, 1, 2]);
  assert.deepEqual([...graph.edgeDst], [1, 0, 1, 0, 2]);
});

test('only distinct proven calls count toward 200, including off-index targets', () => {
  const funcs = BigUint64Array.of(4096n, 4128n, 4160n);
  const to = BigUint64Array.from({ length: 203 }, (_, i) => BigInt(i));
  to.set([0n, 888n, funcs[1], funcs[2]], 199);
  const kinds = new Uint8Array(to.length);
  kinds[200] = 7;
  const result = compare(funcs, new BigUint64Array(to.length).fill(funcs[0]), to, kinds);
  assert.deepEqual([...result.edgeDst], [1]);
});

test('cross-batch destinations use global node indices', () => {
  const funcs = BigUint64Array.from({ length: 16385 }, (_, i) => 4096n + BigInt(i * 8));
  const graph = compare(funcs, funcs, funcs.slice().reverse(), null, null, 2);
  assert.equal(graph.edgeDst[0], funcs.length - 1);
  assert.equal(graph.edgeDst.at(-1), 0);
});

test('oversized single caller reuses resolved ends on JS fallback', () => {
  const funcs = BigUint64Array.of(64n, 128n);
  const from = new BigUint64Array(65537).fill(64n);
  const graph = compare(funcs, from, from.slice().fill(128n), null, [128n, 132n], 0);
  assert.deepEqual([...graph.edgeDst], [1]);
});

test('link exports reject invalid block addresses', () => {
  const ex = getHexEngineExports();
  assert.equal(ex.hex_auto_const_refs(0, 36, 1, 1, 0, 0n), -1);
  assert.equal(ex.hex_auto_merge_calls(0, 40, 1, 0, 1, 1, 1, 0), -1);
});
