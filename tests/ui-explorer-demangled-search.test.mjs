import test from 'node:test';
import assert from 'node:assert/strict';
import { queryFunctionsFast } from '../js/ui/explorer-index.js';
import { SymbolIndex } from '../js/symbols.js';

test('queryFunctionsFast matches demangled C++ names (e.g. Base::foo)', async () => {
  const sym = new SymbolIndex({
    funcs: [0x1000n, 0x2000n],
    names: ['_ZN4Base3fooEi', 'plain_helper'],
    addrs: [0x1000n, 0x2000n],
    regions: [],
  });
  const res = await queryFunctionsFast({ symbols: sym }, 'Base::foo');
  assert.equal(res.total, 1);
  assert.equal(res.items[0].addr, 0x1000n);
});

test('REG-FUNCTION-SUBSTRINGS: positions match either label once, never across labels or chunks', async () => {
  const { buildFunctionSubstrings, mergeFunctionSubstrings, functionSubstringCandidates } =
    await import('../js/ui/function-substrings.js');
  const names = [null, 'abc', 'def', 'abcabc', '東京😀', '', 'x\0abc', 'abc', null];
  const demangled = ['', 'def', null, 'abc', 'abc', 'base::foo', '', 'abc', 'abc'];
  const left = buildFunctionSubstrings(names.slice(0, 4), demangled.slice(0, 4));
  const right = buildFunctionSubstrings(names.slice(4), demangled.slice(4));
  const parts = [left, right];
  const index = mergeFunctionSubstrings(parts);
  assert.equal(index.length, names.length);
  for (const q of ['abc', 'abcdef', 'cde', 'abc東', '東京', '😀', '京😀', 'base::foo', 'notfound']) {
    const expected = names.flatMap((name, i) => name?.includes(q) || demangled[i]?.includes(q) ? [i] : []);
    const hits = functionSubstringCandidates(index, q);
    assert.deepEqual(hits, Uint32Array.from(expected), q);
    structuredClone(hits, { transfer:[hits.buffer] });
    assert.deepEqual(functionSubstringCandidates(index, q), Uint32Array.from(expected));
  }
  parts[0] = buildFunctionSubstrings(['abc', null, null, 'new']);
  assert.deepEqual([...functionSubstringCandidates(mergeFunctionSubstrings(parts), 'abc')], [0,4,6,7,8]);
  assert.deepEqual([...functionSubstringCandidates(index, 'abc')], [1,3,4,6,7,8]);
});

test('REG-FUNCTION-SUBSTRINGS: unsupported input or exhausted budget requests the full scan', async () => {
  const { buildFunctionSubstrings, mergeFunctionSubstrings, functionSubstringCandidates,
    MAX_SUBSTRING_ROWS, MAX_SUBSTRING_UNITS, MAX_SUBSTRING_PARTS } =
    await import('../js/ui/function-substrings.js');
  const index = buildFunctionSubstrings(['foo', 'bar']);
  for (const q of ['', 'foo bar', 'o\0b', 'x'.repeat(257)]) assert.equal(functionSubstringCandidates(index, q), null);
  assert.equal(functionSubstringCandidates(null, 'foo'), null);
  assert.equal(buildFunctionSubstrings(['foo'], []), null);
  assert.equal(buildFunctionSubstrings([new String('abc')]), null);
  assert.equal(buildFunctionSubstrings(new Array(MAX_SUBSTRING_ROWS + 1)), null);
  assert.equal(buildFunctionSubstrings(['x'.repeat(MAX_SUBSTRING_UNITS)]), null);
  assert.equal(mergeFunctionSubstrings([index, null]), null);
  assert.equal(mergeFunctionSubstrings(new Array(MAX_SUBSTRING_PARTS + 1).fill(index)), null);
  const big = buildFunctionSubstrings(['x'.repeat(MAX_SUBSTRING_UNITS / 2)]);
  assert.equal(mergeFunctionSubstrings([big, big]), null);
  const limit = buildFunctionSubstrings(new Array(4096).fill('abc'));
  assert.equal(functionSubstringCandidates(limit, 'abc').length, 4096);
  assert.equal(functionSubstringCandidates(mergeFunctionSubstrings([limit, limit]), 'abc'), null);
});

test('REG-FUNCTION-SUBSTRINGS: offset transfer cannot turn a match into a false miss', async () => {
  const { buildFunctionSubstrings, mergeFunctionSubstrings, functionSubstringCandidates } =
    await import('../js/ui/function-substrings.js');
  const part = buildFunctionSubstrings(['', 'hit']);
  const merged = mergeFunctionSubstrings([part]);
  const copy = structuredClone(part, { transfer:[part.ends.buffer] });
  assert.equal(functionSubstringCandidates(part, 'hit'), null);
  assert.equal(functionSubstringCandidates(merged, 'hit'), null);
  assert.equal(mergeFunctionSubstrings([part]), null);
  assert.deepEqual(functionSubstringCandidates(copy, 'hit'), Uint32Array.of(1));
});
