import assert from 'node:assert/strict';
import test from 'node:test';
import {resolveCanonicalTypeSize as width, promoteStructMemberSafe as put} from '../../js/analysis/types/core/safe-type-promote.js';

test('143 strip chained qualifiers, not substrings, before forbidden-name and array sizing', () => {
  for (const archPtrBytes of [4,8]) {
    const opts={archPtrBytes};
    assert.equal(width('const volatile uint32_t restrict',opts),4);
    assert.equal(width('const char *[4]',opts),archPtrBytes*4);
    assert.equal(width('void *[2][4]',opts),archPtrBytes*8);
    assert.equal(width('volatile const constructor * restrict',opts),null);
    assert.equal(width('volatile uint32_tfoo',opts),null);
  }
});

test('143 implicit type matches exact width, reserved trailing space is not discarded',()=>{
  for (const size of [1,2,3,4,8,13,16]) {
    const store={S:{byteSize:32,members:[]}};
    const out=put(store,'S',{offset:3,size});
    assert.equal(out.ok,true);
    assert.equal(out.member.size,size);
    assert.equal(width(out.member.type),size);
    assert.equal(store.S.byteSize,32);
    assert.equal(put(store,'S',{offset:32,size:2}).struct.byteSize,34);
  }
});

test('144 pointer-width typedefs and array declarators on two ABIs',()=>{
  for(const archPtrBytes of [4,8]){
    const opts={archPtrBytes};
    for (const type of ['size_t','ssize_t','uintptr_t','intptr_t','ptrdiff_t','int (*)[4]','void (*)(int)']) {
      assert.equal(width(type,opts),archPtrBytes,type);
    }
    assert.equal(width('uint32_t *[4]',opts),4*archPtrBytes);
    const store=new Map([['S',{byteSize:48,members:[]}]]);
    const out=put(store,'S',{offset:4,type:'size_t'},opts);
    assert.equal(out.member.size,archPtrBytes);
    assert.equal(out.struct.byteSize,48);
    assert.equal(put(store,'S',{offset:12,size:5}).member.type,'uint8_t[5]');
  }
});

test('145 iterative dimensions, invalid bounds and known structures',()=>{
  assert.equal(width('int'+'[1]'.repeat(14000)),4);
  for(const bad of ['int[]','int[-1]','unsigned char[0]','int[2.5]','void *[0]','char[9007199254740992]','int[9007199254740991]','int[4294967296][4294967296]']) {
    assert.equal(width(bad),null,bad);
  }
  for(const knownStructs of [new Map([['S',{byteSize:12}]]),{'struct S':{byteSize:12}}]){
    assert.equal(width('struct S[2][5]',{knownStructs}),120);
  }
  assert.equal(width('Ghost[2]',{knownStructs:Object.create({Ghost:{byteSize:2}})}),null);
  assert.equal(width('int (*)[4]'),8);
  assert.equal(width('void (*)(int)'),8);
});

test('145 changing width drops stale nominal type but preserves a same-width member',()=>{
  for (const size of [4,5]) {
    const s={S:{members:[{name:'elm',type:'int',offset:0,size:4,confidence:1}],byteSize:8}};
    const p=put(s,'S',{offset:0,size,confidence:3},{resolution:'replace_overlapping'});
    assert.equal(p.ok,true);
    assert.equal(p.member.type,size===4?'int':'uint8_t[5]');
    assert.equal(p.member.size,width(p.member.type));
    assert.deepEqual(s.S.members.map(m=>[m.offset,m.size,m.type]), [[0,size,p.member.type]]);
  }
});
