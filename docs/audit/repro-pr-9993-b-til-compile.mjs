import test from 'node:test';
import assert from 'node:assert/strict';
import {compileTil1, Til1View, validateTil1Buffer} from '../../js/analysis/types/core/til-binary-compiler.js';

for (const id of [165,166]) {
  test(id+' function bucket bound follows deduplication', () => {
    const functions = Array.from({length:65535},(_,i)=>({name:'f'+i}));
    const compiled = compileTil1({functions:[...functions,functions[0]]});
    assert.equal(new DataView(compiled.buffer).getUint32(8,true),65535);
    assert.equal(validateTil1Buffer(compiled).ok,true);
    assert.throws(()=>compileTil1({functions:[...functions,{name:'extra'}]}),/65535/);
  });
  test(id+' implicit TIDs use requested base, range cap and reserved ID even on non-relative input', () => {
    const buf = compileTil1({localTidRelative:false,types:[{name:'First'},{name:'Second'},{name:'End'}]});
    const limited = new Til1View(buf,{tidBase:0x5000,tidCap:1});
    assert.equal(limited.getTypeByTid(0x5000)?.name,'First');
    assert.equal(limited.getTypeByTid(0x5001),null);
    assert.equal(limited.getTypeByName('Second')?.tid,0xffff);
    const upper = new Til1View(buf,{tidBase:0xfffe});
    assert.equal(upper.getTypeByName('First')?.tid,0xfffe);
    assert.equal(upper.getTypeByName('End')?.tid,0xffff);
    assert.equal(upper.getTypeByTid(0xffff),null);
  });
  test(id+' exact signed integer crossing both safe-integer boundaries', () => {
    const values = [-9007199254740993n,Number.MIN_SAFE_INTEGER,Number.MAX_SAFE_INTEGER,9007199254740993n];
    const enums = [{tid:0x1000,items:values.map((v,i)=>({name:'e'+i,value:v.toString()}))}];
    const view = new Til1View(compileTil1({enums}));
    assert.deepEqual(view.parseExtChunk().enums[0].items.map(i=>i.value), values);
  });
}

test('165 rejects non-integral or silent coercions in enum values', () => {
  const format = value => compileTil1({enums:[{tid:0x1000,items:[{name:'x',value}]}]});
  for (const value of [1.5,NaN,Infinity,true,'','  ','1.5','2e4',{}]) assert.throws(()=>format(value));
  assert.equal(new Til1View(format('0x10')).parseExtChunk().enums[0].items[0].value,16);
});

test('166 width does not wrap and selector directory is bounded on write and read', () => {
  const types = [{tid:0x1000,name:'wide',bits:256},{tid:0x1001,name:'neg',bits:-1}];
  const bytes = compileTil1({types});
  const view = new Til1View(bytes);
  // Newer format also stores exact full byte size in ExtChunk.
  assert.ok(view.getTypeByName('wide').bits >= 255);
  assert.equal(view.getTypeByName('neg').bits,0);
  const selectors = Array.from({length:65536},(_,i)=>({name:'sel'+i}));
  assert.throws(()=>compileTil1({selectors}),/65535/);
  new DataView(bytes.buffer).setUint32(12,65536,true);
  assert.match(validateTil1Buffer(bytes).error,/sel_count.*65535/);
});
