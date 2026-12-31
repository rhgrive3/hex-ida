import test from 'node:test';
import assert from 'node:assert/strict';
import { openBinary } from '../js/binary/index.js';
import { loaderTruth } from './helpers/loader-truth.mjs';

const functionStarts = (image) => image.symbols
  .filter((s) => s.kind === 'function' || image.functions.some((f) => f.address === s.address))
  .map((s) => s.address).filter((a) => a != null).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

for (const name of ['m64.dylib', 'mx64.dylib']) {
  test(`REG-LLD-UNWIND-TAIL ${name}: an open final range does not discard the whole table`, async () => {
    // The last function carries no unwind data, so ld64.lld writes a last entry
    // equal to the first-level sentinel. The old parser rejected every entry.
    const image = await openBinary(loaderTruth(name), {});
    assert.deepEqual(image.warnings, []);
    const tail = image.symbols.find((s) => s.name === '_tail_function').address;
    assert.equal(image.unwindEntries.length, 19);
    assert.equal(image.unwindEntries.some((e) => e.start === tail), false, 'the tail start has no proven end');
    const thrower = image.unwindEntries.find((e) => e.start === image.symbols.find((s) => s.name === '_may_throw').address);
    assert.ok(thrower.lsda, 'exception table of may_throw survives');
  });

  test(`REG-UNWIND-FOLDED-RANGE ${name}: ranges folded by lld are split at LC_FUNCTION_STARTS`, async () => {
    // take: __ZN5Shape6weightEv + its thunk share one entry in __unwind_info.
    // Published as is, the first function owned the bytes of its neighbour.
    const image = await openBinary(loaderTruth(name), {});
    const starts = [...new Set(functionStarts(image))];
    assert.ok(image.unwindEntries.some((e) => e.folded === true));
    for (const entry of image.unwindEntries) {
      const next = starts.find((a) => a > entry.start);
      assert.ok(starts.includes(entry.start), `0x${entry.start.toString(16)} is a symbol`);
      assert.ok(next === undefined || entry.end <= next, `0x${entry.start.toString(16)} ends before its neighbour`);
    }
  });
}
