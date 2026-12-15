import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { addRange, addRanges, createOffsetRange } from '../../js/analysis/pointsto/lattice.js';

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
      for (const result of [addRange(a,d,width),addRanges(a,b,width),addRanges(b,a,width)]) {
        assert.equal(result.lost, overflow ? 'width-overflow' : null);
        if (overflow) assert.deepEqual([result.range.min, result.range.max], [null,null]);
        count++;
      }
    }
  }
}
console.log(count, 'range results passed');

// Exercise only hex text validation and byte output. Assembly is unreachable.
const read = file => readFileSync(new URL('../../js/'+file,import.meta.url),'utf8');
const model = read('ui/patch-studio-model.js');
const bytes = read('patch.js');
const extract = (s, name) => {
  const start = s.indexOf('export function '+name+'(');
  assert.ok(start >= 0);
  const end = s.indexOf('\n}', start);
  assert.ok(end > start);
  return s.slice(start+7,end+2);
};
const helpers = bytes.split('\n').filter(line => /^export function (parseHexBytes|isHexBytes)\(/.test(line)).map(line=>line.slice(7)).join('\n');
const build = Function('pick','decodeArm64PatchWord',helpers+'\n'+extract(model,'buildPatchInput')+'\nreturn buildPatchInput;')((a,b)=>b,()=>null);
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
