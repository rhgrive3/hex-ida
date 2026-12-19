import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { buildPatchInput as build } from '../../js/ui/patch-studio-model.js';
import assert from 'node:assert/strict';
import { addRange, addRanges, createOffsetRange } from '../../js/analysis/pointsto/lattice.js';

const hashes = {
  'analysis/pointsto/lattice.js': '73c45759d7f2a2f6c1caf3109786f80d1dfb4293',
  'ui/patch-studio-model.js': '0ce936c7b71b7cdbe9875455e8aac2996c909a0b',
  'patch.js': 'b99895f7e5ab2845e39e555637824e3236d0fe4c',
};
for (const [file, expected] of Object.entries(hashes)) {
  const buf = readFileSync(new URL('../../js/'+file, import.meta.url));
  assert.equal(createHash('sha1').update('blob '+buf.length+'\0').update(buf).digest('hex'), expected, file);
}

// Compare with the finite extrema represented by each open end.
let count = 0;
for (const width of [2, 8, 16, 32, 64, 128, 512]) {
  const half = 1n << BigInt(width - 1);
  const min = -half, max = half - 1n;
  for (const [lo, hi] of [[null,null],[null,0n],[0n,null],[min,max],[0n,0n]]) {
    const a = createOffsetRange(lo, hi);
    for (const d of [-1n,0n,1n]) {
      const b = createOffsetRange(d,d);
      const overflow = (lo ?? min) + d < min || (hi ?? max) + d > max;
      const scalar = [lo === null ? null : lo+d, hi === null ? null : hi+d];
      const ranged = lo === null || hi === null ? [null,null] : [lo+d,hi+d];
      const noBound = [null,null];
      for (const [result, expected] of [
        [addRange(a,d,width), scalar], [addRanges(a,b,width), ranged], [addRanges(b,a,width), ranged],
      ]) {
        assert.equal(result.lost, overflow ? 'width-overflow' : null);
        const [expectedMin, expectedMax] = overflow ? noBound : expected;
        assert.deepEqual([result.range.min, result.range.max, result.range.exact],
          [expectedMin, expectedMax, expectedMin !== null && expectedMin === expectedMax]);
        count++;
      }
    }
  }
}
console.log(count, 'range results passed');

// Exercise hex input through the public editor model without entering its assembly branch.
let tested = 0;
for (let i=1;i<=7;i++) for (const sep of [' ', ',', '\t', ', ']) for (const prefix of ['', '0x', '0X']) {
  const digits = '0123abcd';
  const result = build('hex', prefix+digits.slice(0,i)+sep+prefix+digits.slice(i), 0);
  assert.equal(result.ok, i%2===0);
  if (result.ok) assert.deepEqual([...result.bytes],[1,35,171,205]);
  tested++;
}
for (const bad of ['',',','0x','GG','01','1234567','00 0x 123456']) {
  assert.equal(build('hex',bad,0).ok,false);
  tested++;
}
console.log(tested, 'hex text cases passed');
