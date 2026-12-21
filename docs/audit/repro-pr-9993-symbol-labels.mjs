// #9993, frozen 351–352. Only in-memory names and display rows; no file input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SymbolIndex } from '../../js/symbols.js';

const ids = (...values) => BigUint64Array.of(...values);
const band = (from, to) => ({ vmAddr: from, size: to - from, exec: true });

test('351: prefixed and decimal metadata spellings label the same row', () => {
  const row = { name: 'April' };
  for (const k of [26n, 26, '26', '0x1a', ' 0X001A ']) {
    for (const entries of [new Map([[k, row]]), { [k]: row }]) {
      const labels = new SymbolIndex({ funcPrototypes: entries, functionDwarfTypes: entries });
      assert.equal(labels.functionPrototypeAt(26n), row);
      assert.equal(labels.functionDwarfTypesAt('0X1a'), row);
    }
  }
});

test('351/352: bare global string IDs are hexadecimal; numeric IDs stay numeric', () => {
  const row = { name: 'May' };
  for (const key of ['10', '0010', '0x0010', ' 0X0010 ']) {
    for (const entries of [new Map([[key, row]]), { [key]: row }]) {
      const labels = new SymbolIndex({ dwarfGlobals: entries });
      assert.equal(labels.dwarfGlobalAt(16n), row);
      assert.equal(labels.dwarfGlobalAt(10n), null);
      assert.deepEqual([...labels.allDwarfGlobals().keys()], ['10']);
    }
  }
  const labels = new SymbolIndex({ dwarfGlobals: new Map([[0n, row], [10, row], [16n, row]]) });
  assert.deepEqual([...labels.allDwarfGlobals().keys()], ['0', 'a', '10']);
});

test('351/352: labels and functionList honor renames and the last alias; symbolList keeps raw aliases', () => {
  const symbols = new SymbolIndex({
    addrs: ids(4n, 8n, 8n, 8n, 24n), names: ['A', 'B', 'C', 'D', 'E'],
    funcs: ids(4n, 8n, 16n, 24n), funcEnds: ids(8n, 16n, 24n, 32n),
  });
  const range = band(8n, 24n);
  for (const [rename, name] of [['', 'D'], ['六月', '六月'], ['', 'D']]) {
    symbols.rename(8n, rename);
    assert.equal(symbols.nameAt(8n), name);
    assert.equal(symbols.label(10n), name + '+0x2');
    assert.equal(symbols.label(16n), null);
    assert.deepEqual(symbols.functionList(range).map(x => x.name), [name, null]);
    assert.equal(symbols.functionList(range, 1)[0].name, name);
    // Raw entries keep their original order and names, even while the display label is overridden.
    assert.deepEqual(symbols.symbolList({ region: range }).map(x => x.name), ['B', 'C', 'D']);
  }
});

test('351: overlapping named rows recover the outer entry after the inner row ends', () => {
  const symbols = new SymbolIndex({
    addrs: ids(4n, 12n), names: ['Outer', 'Inner'], funcs: ids(4n, 12n),
    funcEnds: ids(28n, 16n), regions: [band(0n, 32n), band(12n, 16n)],
  });
  const rows = symbols.functionList();
  for (const [at, name] of [[11n, 'Outer'], [12n, 'Inner'], [15n, 'Inner'],
    [16n, 'Outer'], [27n, 'Outer'], [28n, null]]) {
    const index = symbols.functionAt(at)?.index;
    assert.equal(rows[index]?.name ?? null, name);
    const start = symbols.functionStartAt(at);
    assert.equal(start == null ? null : symbols.nameAt(start), name);
  }
});

test('352: visible text stops at its declared end, next row, gap and nested band', () => {
  const bounded = new SymbolIndex({
    addrs: ids(8n, 12n), names: ['A', 'Local'], funcs: ids(8n, 32n), funcEnds: ids(16n, 40n),
  });
  assert.equal(bounded.label(15n), 'Local+0x3');
  assert.equal(bounded.label(16n), null);
  assert.equal(bounded.label(35n), null);
  for (const reverse of [false, true]) {
    const regions = [band(0n, 64n), band(16n, 32n), band(16n, 24n), band(72n, 80n)];
    const labels = new SymbolIndex({
      addrs: ids(8n), names: ['April'], regions: reverse ? regions.reverse() : regions,
    });
    const atTie = new SymbolIndex({ addrs: ids(16n), names: ['Short'], regions });
    assert.equal(atTie.label(23n), 'Short+0x7');
    assert.equal(atTie.label(24n), null);
    for (const [at, name] of [[15n, 'April+0x7'], [16n, null], [24n, null],
      [32n, 'April+0x18'], [64n, null], [72n, null]]) assert.equal(labels.label(at), name);
  }
});

test('352: a name lookup in a gap does not walk the whole expired prefix', () => {
  const regions = Array.from({ length: 128 }, (_, i) => band(i * 4, i * 4 + 2));
  const labels = new SymbolIndex({ addrs: ids(508n), names: ['July'], regions });
  let reads = 0;
  for (const row of labels.functionRegions) {
    const end = row.end;
    Object.defineProperty(row, 'end', { get() { reads++; return end; } });
  }
  assert.equal(labels.label(510n), null);
  assert.ok(reads <= 8, 'expired region ends read: ' + reads);
});
