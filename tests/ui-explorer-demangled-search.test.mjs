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
