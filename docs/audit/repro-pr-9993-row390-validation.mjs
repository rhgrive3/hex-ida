// Complete fixtures independently validated first; separate #3934 partial-editor
// samples exercise the project’s published fallback contract. No instantiation.
import assert from 'node:assert/strict';
import {parseWasm} from '../../js/managed/wasm/parser.js';
import {withHistoricalModule, liveModule} from './pr-9993-J3-base-loader.mjs';
const path='js/managed/wasm/validator.js';
const i=0x7f, l=0x7e, I=[0x41,0], L=[0x42,0], drop=0x1a;
const vec = a => { assert(a.length<128); return [a.length,...a]; };
const sec=(id,x)=>[id,...vec(x)];
function fixture(code,results=[]) {
  // One function, one table and one memory. Byte lengths are all single ULEBs.
  const bytes = Uint8Array.from([0,97,115,109,1,0,0,0,
    ...sec(1,[1,0x60,0,...vec(results)]), ...sec(3,[1,0]),
    ...sec(4,[1,0x70,0,1]), ...sec(5,[1,3,1,1]),
    ...sec(10,[1,...vec([0,...code,11])])]);
  assert(WebAssembly.validate(bytes),'independent engine rejected '+code);
  return parseWasm(bytes);
}
const complete = [
  [[...I,...I,...I,0x1c,1,i],[i]],
  [[...L,...L,...I,0x1c,1,l],[l]],
  [[0x3f,0],[i]], [[...I,0x40,0],[i]], [[...L,0x50],[i]],
];
for (const op of [0x30,0x31,0x32,0x33,0x34,0x35]) {
  for (let a=0;a<=((op-0x30)>>1);++a) complete.push([[...I,op,a,0],[l]]);
}
for (const op of [0x3c,0x3d,0x3e]) {
  for (let a=0;a<=op-0x3c;++a) complete.push([[...I,...L,op,a,0],[]]);
}
const v=[0xfd,12,...Array(16).fill(7)];
const partial = [
  [0x43,0,0,0,0,drop], [0x44,0,0,0,0,0,0,0,0,drop],
  [0xd0,0x70,drop], [...I,0x25,0,drop], [...I,0xd0,0x70,0x26,0],
  [...I,...I,...I,0xfc,10,0,0], [...I,...I,...I,0xfc,11,0],
  [0xfc,16,0,drop], [...I,...I,...I,0xfc,14,0,0],
  [...v,drop], [...I,0xfd,0,4,0,drop], [...I,...v,0xfd,11,4,0],
  [...v,0xfd,21,0,drop], [...I,...v,0xfd,84,0,0,0,drop],
  [...I,0xfe,0x10,2,0,drop], [0xfe,3,0],
];
const suffix=[...I,...I,...I,0x1b];
function verify(m,label) {
  const base=label==='base';
  const validate=(body,results) => m.validateWasmFunctionTypes(0,fixture(body,results));
  for (const [code,results] of complete) {
    assert.equal(validate(code,results).complete,!base,label+': '+code);
  }
  for (const code of partial) {
    const r=validate([...code,...suffix],[i]);
    assert.equal(r.complete,false);
    assert.deepEqual([...r.selectTypes], base ? [] : [[code.length+suffix.length-1,i]],
      label+': suffix after '+code);
  }
  for (const order of [[0,1],[1,0]]) {
    const mixed=[2,l,0,...I,0x0e,1,...order,11,drop,...I];
    if (base) assert.throws(()=>validate(mixed,[i]),/wasm-branch-table-type-mismatch/);
    else assert.equal(validate(mixed,[i]).complete,true);
    const same=[2,i,...I,...I,0x0e,1,...order,11];
    assert.equal(validate(same,[i]).complete,true);
  }
  for (const [body,results] of [
    [[...I,0x28,2,0],[i]], [[...I,...L,0x37,3,0],[]], [suffix,[i]],
  ]) assert.equal(validate(body,results).complete,true);
  // The #3934 editor exposes an unfinished float literal as partial: do
  // not turn it into exact output or consume trailing bytes as operations.
  for (const op of [0x43,0x44]) {
    const unfinished = {...fixture([]),codeBodies:[{locals:[],bytecode:Uint8Array.of(op,1,0)}]};
    const read=()=>m.validateWasmFunctionTypes(0,unfinished);
    if (label==='source') assert.throws(read,/wasm-truncated-f(32|64)-immediate/);
    else assert.equal(read().complete,false);
  }
  console.log(label,'typed operations',complete.length,'partial + following select',partial.length,'branches=4 unchanged=3 partial-editor=2');
}
await withHistoricalModule('fd1781379',path,m=>verify(m,'base'));
await withHistoricalModule('72ed8f6a483e',path,m=>verify(m,'source'));
verify(await liveModule(path),'live');
