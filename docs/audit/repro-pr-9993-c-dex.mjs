import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const load=file=>import(pathToFileURL(resolve(file)));
const {adaptManagedImage:adapt}=await load('js/managed/adapter.js');
const {dexMethod,buildDex}=await load('tests/phase11/fixtures/medium-dex.mjs');
const {applyDexIntegrity}=await load('tests/phase11/fixtures/dex-integrity.mjs');
const {parseDex,probeDex}=await load('js/managed/dex/parser.js');
const {liftDexMethod}=await load('js/managed/dex/lifter.js');
const {captureDexValidationMetadata,validateDexMethod}=await load('js/managed/dex/validation.js');
const dex=(words,opt={})=>liftDexMethod(0,dexMethod(words,opt));
function validate(image) {
  const fn=liftDexMethod(0,image);
  return validateDexMethod({...fn,metadata:{...fn.metadata,dexValidation:captureDexValidationMetadata(0,image)}});
}
function check(name,run) {
  try { console.log(name,'ok',run()); } catch(e) { console.error(name,'failed',e);process.exitCode=1; }
}
check('280',()=>{
  const wasm=(im,extra={})=>adapt(im,{frontendId:'wasm',...extra});
  const dalvik=im=>adapt(im,{frontendId:'dex'});
  const method=codeOff=>({methods:[{name:'m',classType:'LTest;'}],classes:[{directMethods:[{methodIdx:0,codeOff}]}]});
  const large='0x21000000000001';
  const img=wasm({sections:[{id:10,offset:large,size:'0x18'}]},{fileSize:'0x21000000000020'});
  assert.equal(img.fileSize,0x21000000000020n);
  assert.equal(img.sections[0].address,BigInt(large));assert.equal(img.sections[0].size,24n);
  assert.equal(dalvik(method(large)).functions[0].address,BigInt(large));
  for (const zero of [0,0n,'0','0x0']) assert.equal(dalvik(method(zero)).functions.length,0);
  for(const invalid of [-1,-1n,2**54,1.1,'',false,{},'00']) {
    assert.throws(()=>wasm({},{fileSize:invalid}),/invalid-file-size/);
    assert.throws(()=>wasm({sections:[{id:10,offset:invalid}]}),/invalid-wasm-section-offset/);
    assert.throws(()=>wasm({sections:[{id:11,size:invalid}]}),/invalid-wasm-section-size/);
    assert.throws(()=>dalvik(method(invalid)),/invalid-dex-code-offset/);
    assert.throws(()=>dalvik({dataSection:{size:1,offset:invalid}}),/invalid-dex-data-section/);
  }
  assert.throws(()=>wasm({sections:[null]}),/invalid-wasm-section/);
  assert.throws(()=>dalvik({classes:[{directMethods:[null]}]}),/invalid-dex-method-definition/);
  assert.throws(()=>adapt({},{frontendId:'other'}),/unsupported-frontend/);
  assert.throws(()=>wasm([]),/image-invalid/);
  for(const im of [{memories:[{addressType:'i64'}]},{imports:[{desc:{kind:2,limits:{addressType:'i64'}}}]},{imports:[{desc:{kind:2,addressType:'i64'}}]}]) {
    assert.equal(wasm(im).arch,'wasm64');
  }
  assert.equal(wasm({memories:{},imports:{}}).arch,'wasm32');
  return 'precise >2^53 integers, zero offsets, 40 numeric and 4 shape negatives, Wasm memory width';
});
check('286',()=>{
  for(const [mut,reason] of [
    [m=>m.rawBytes=m.rawBytes.slice(0,17),'dex-truncated-code-item'],
    [m=>delete m.rawBytes,'dex-raw-bytes-required'],
    [m=>m.rawBytes=m.rawBytes.slice(0,20),'dex-truncated-instructions'],
    [m=>m.classes[0].directMethods[0].codeOff=-1,'dex-invalid-method-definition']
  ]) {
    const m=dexMethod([14]);mut(m);const f=liftDexMethod(0,m);
    assert.notEqual(f.aggregateCompleteness,'exact');
    assert.ok(f.bundles[0].unknownEffects.some(e=>e.reason===reason));
  }
  assert.ok(dex([]).bundles[0].unknownEffects.some(e=>e.reason==='dex-empty-instruction-stream'));
  for(const op of [10,11,12])assert.ok(dex([op,14]).bundles[0].unknownEffects.some(e=>e.reason==='dex-move-result-without-producer'));
  return '4 preconditions, empty method and 3 orphan result cases';
});
check('286/287',()=>{
  for(const [word,type,reason] of [[14,'V',null],[14,'I','dex-return-category-mismatch'],[14,'Q','dex-return-type-unresolved'],[14,undefined,'dex-return-type-unresolved'],[270,'V','dex-reserved-high-byte-nonzero']]) {
    const f=dex([word],{methods:[{name:'m',classType:'LTest;',proto:{params:[],returnType:type}}]});
    assert.equal(f.aggregateCompleteness,reason?'partial':'exact');
    if(reason) assert.ok(f.bundles[0].unknownEffects.some(u=>u.reason===reason));
  }
  assert.equal(dex([14],{methods:[{name:'m',classType:'LTest;'}]}).aggregateCompleteness,'exact');
  return '5 descriptor/high-byte cases plus the instruction-only #3945 control';
});
check('286/290',()=>{
  for (const [word,valid] of [[0x0e,true],[0x27,true],[0x00,false],[0x128,false]]) {
    const im=dexMethod([word,13,14],{tries:[{start:0,count:1,handlerOff:1}],handlers:[1,0,1]});
    const lifted=liftDexMethod(0,im).bundles[1];
    assert.equal(lifted.completeness==='exact',valid);
    assert.equal(validate(im).errors.some(e=>e.code==='dex-move-exception-control-flow-entry-invalid'),!valid);
  }
  assert.ok(validate(dexMethod([13,14])).errors.some(e=>e.code==='dex-move-exception-not-handler-entry'));
  for(const count of [0,5,6,15]) {
    const im=dexMethod([(count<<12)|0x24,0,0,14],{types:['[I']});
    assert.equal(validate(im).errors.some(e=>e.code==='dex-filled-new-array-count-invalid'),count>5);
  }
  return 'normal branch/fallthrough vs terminate handler entry, orphan exception, four 35c counts';
});
check('288',()=>{
  const {bytes}=buildDex();const padded=new Uint8Array(bytes.length+13);padded.set(bytes,5);
  for(const b of [new DataView(padded.buffer,5,bytes.length),bytes.buffer,Array.from(bytes),bytes]) {
    assert.ok(probeDex(b).supported);assert.equal(parseDex(b).fields[0].name,'x');
  }
  assert.equal(probeDex(null).supported,false);
  const mutated=(name,type)=>buildDex({fields:[{classType:'LTest;',name,type}]}).bytes;
  assert.throws(()=>parseDex(mutated('foo/bar','I')),/dex-invalid-field-name/);
  assert.throws(()=>parseDex(mutated('x','V')),/dex-invalid-(?:field-type|type-descriptor)/);
  const m=buildDex({methods:[{classType:'LTest;',name:'foo',returnType:'V',params:[],flags:9,words:[]}]}).bytes;
  assert.throws(()=>parseDex(m),/dex-empty-instruction-stream/);
  return 'offset DataView, buffer, array, bytes, bad field name / void / empty stream';
});
check('289',()=>{
  const {bytes,layout:l}=buildDex();
  const mapCode=l.mapOff+4+12*l.maps.findIndex(m=>m[0]===0x2001);
  for(const [k,v,regex,size] of [
    [44,4,/invalid-link-section/],[48,80,/invalid-link-section/],[108,100,/invalid-data-section/],
    [l.classes+20,l.codeOffsets[0],/invalid-annotations-offset/],[l.classes+20,l.dataStart,/invalid-annotations-offset/],
    [l.codeOffsets[0]+6,65535,/invalid-code-range/,2],[l.codeOffsets[0]+12,900,/invalid-code-range/],
    [mapCode+4,2,/invalid-map-item-range/],[mapCode+8,l.codeOffsets[0]-4,/invalid-code-offset/]
  ]) {
    const b=bytes.slice(),dv=new DataView(b.buffer);
    if(size===2)dv.setUint16(k,v,true);else dv.setUint32(k,v,true);
    assert.throws(()=>parseDex(applyDexIntegrity(b)),regex);
  }
  assert.equal(parseDex(bytes).classes[0].directMethods[0].codeOff,l.codeOffsets[0]);
  return '9 fresh-integrity mutations for link, data, annotations, code/tries and map anchors and 1 valid';
});
