import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const load=file=>import(pathToFileURL(resolve(file)));
const {parseJvm,probeJvm}=await load('js/managed/jvm/parser.js');
const {verifyJvmMethod}=await load('js/managed/jvm/verifier.js');
const U=(...a)=>Uint8Array.from(a);
const u2=n=>[n>>>8,n&255];
const u4=n=>[n>>>24,(n>>>16)&255,...u2(n)];
const utf=s=>[1,...u2(s.length),...Buffer.from(s)];
const entry=(tag,...indices)=>[tag,...indices.flatMap(u2)];
const attr=(index,data)=>[...u2(index),...u4(data.length),...data];
const list=entries=>[...u2(entries.length),...entries.flat()];
function klass({name='Widget',flags=0x21,superIndex=4,extras=[],interfaces=[],fields=[],methods=[],attrs=[],major=61}={}) {
  const cp=[utf(name),entry(7,1),utf('java/lang/Object'),entry(7,3),utf('fn'),utf('()V'),utf('Code'),utf('StackMapTable'),...extras];
  return U(...u4(0xcafebabe),0,0,...u2(major),...u2(cp.length+1),...cp.flat(),
    ...u2(flags),0,2,...u2(superIndex),...list(interfaces),...list(fields),...list(methods),...list(attrs));
}
function member({bytes=[0xb1],nested=[],catches=[],stack=2,flags=9}={}) {
  const code=[...u2(stack),0,1,...u4(bytes.length),...bytes,...list(catches),...list(nested)];
  return [...u2(flags),0,5,0,6,...list([attr(7,code)])];
}
const {JvmFrontend}=await load('js/managed/jvm/frontend.js');
const frontend=new JvmFrontend();
async function lift(bytes,opt={}) {
  const image=parseJvm(klass({...opt,methods:[member({...opt,bytes})]}));
  const fx=await frontend.decodeMethod({methodIdx:0},{image});
  const report=verifyJvmMethod(fx,{image});
  return {image,fx,report,b:fx.bundles[0]};
}
async function check(name,run) {
  try { console.log(name,'ok',await run()); } catch(e) { console.error(name,'failed',e);process.exitCode=1; }
}
await check('291',async()=>{
  const extras=[utf('[I'),entry(7,9),[3,...u4(19)]];
  const mk=bytes=>lift(bytes,{extras});
  const ref={addressSpace:'managed-heap',kind:'address',widthBits:32};
  const valid=(await mk([0xbb,0,2,0x57,0xb1])).b;
  assert.equal(valid.producedValues[0].valueType,'Widget');
  assert.deepEqual(valid.producedValues[0].type,ref);
  const invalid=await mk([0xbb,0,10,0x57,0xb1]);
  assert.ok(invalid.report.errors.some(e=>e.code==='jvm-new-array-class-forbidden'));
  assert.equal(invalid.b.producedValues[0].valueType,undefined);
  assert.deepEqual(invalid.b.producedValues[0].type,ref);
  const cast=(await mk([1,0xc0,0,10,0x57,0xb1])).fx.bundles[1];
  assert.equal(cast.producedValues[0].valueType,'[I');
  assert.deepEqual(cast.producedValues[0].type,ref);
  assert.equal((await mk([0x12,11,0x57,0xb1])).b.producedValues[0].constant,19);
  for (const bytes of [[0x12,99],[0x13,0,99],[0x14,0,99]]) {
    const {b}=await mk([...bytes,0xb1]);
    assert.equal(b.completeness,'partial');
    assert.deepEqual(b.producedValues,[]); // #8004: no fabricated constant
    assert.ok(b.unknownEffects.some(u=>u.cpIndex===99));
  }
  for(const op of [0xb2,0xb3,0xb4,0xb5]) {
    const {b}=await mk([op,0,99,0xb1]);
    assert.equal(b.completeness,'partial');
    assert.deepEqual(b.memoryEffects,[]); // #3929: no invented access
    assert.ok(b.unknownEffects.some(u=>u.category==='memory'&&u.cpIndex===99));
    assert.equal((op&1?b.consumedValues:b.producedValues)[0].typeUnknown,true);
    assert.equal(b.consumedValues.some(v=>v.id==='obj'),op>=0xb4);
  }
  return 'new vs checkcast [I, 32-bit heap, typed ldc vs 3 unresolved loads and 4 unresolved fields';
});
await check('292',()=>{
  const module={name:'module-info',flags:0x8000,superIndex:0,extras:[utf('I')]};
  assert.equal(parseJvm(klass(module)).superClassName,null);
  for(const [key,obj] of Object.entries({interfaces:[[0,4]],fields:[[0,1,0,5,0,9,0,0]],methods:[member()]})) {
    assert.throws(()=>parseJvm(klass({...module,[key]:obj})),new RegExp('jvm-invalid-module-'+key));
  }
  assert.throws(()=>parseJvm(klass({extras:[utf('a/b'),utf('I'),entry(12,9,10)]})),/invalid-cp-nameandtype-name/);
  assert.throws(()=>parseJvm(klass({extras:[utf('[I'),entry(7,9)],methods:[member({catches:[[0,0,0,1,0,0,0,10]]})]})),/invalid-catch-type-index/);
  for(const name of ['<init>','<clinit>']) {
    const extras=[utf(name),utf('()V'),entry(12,9,10),entry(11,2,11)];
    assert.doesNotThrow(()=>parseJvm(klass({extras}))); // unused #7615
    assert.throws(()=>parseJvm(klass({extras:[...extras,[15,9,0,12]]})),/invalid-cp-methodhandle-target-name/);
  }
  assert.equal(parseJvm(klass({name:'java/lang/Object',superIndex:0})).superClassName,null);
  assert.throws(()=>parseJvm(klass({name:'java/lang/Object'})),/jvm-object-cannot-have-super-class/);
  return 'module declarations, detached name/type, array catch, unused vs referenced special names, Object root';
});
await check('293 formats',()=>{
  const bytes=klass(),pad=new Uint8Array(bytes.length+11);
  pad.set(bytes,7);
  for(const b of [bytes,bytes.buffer,Array.from(bytes),new DataView(pad.buffer,7,bytes.length)]) {
    assert.equal(parseJvm(b).thisClassName,'Widget');
    assert.equal(probeJvm(b).supported,true);
  }
  const fat=U(...u4(0xcafebabe),...u4(1),...u4(12),...u4(0),...u4(28),...u4(4),...u4(0),0,0,0,0);
  assert.equal(probeJvm(fat).reason,'macho-fat-binary');
  for (const [pos,n] of [[11,99],[19,27],[19,29],[23,0],[27,31]]) {
    const invalid=fat.slice();invalid[pos]=n;
    assert.notEqual(probeJvm(invalid).reason,'macho-fat-binary');
  }
  const mod=(tag,name)=>parseJvm(klass({name:'module-info',flags:0x8000,superIndex:0,extras:[utf(name),entry(tag,9)]}));
  for (const [tag,name] of [[19,'org.mod'],[19,'ok\\@name'],[20,'org/pkg']]) assert.doesNotThrow(()=>mod(tag,name));
  for (const [tag,name] of [[19,'bad@name'],[19,''],[19,'bad\\.'],[20,'org//pkg'],[20,'org.pkg']]) assert.throws(()=>mod(tag,name),/jvm-invalid-cp-(module|package)-name/);
  return '4 input forms; fat header and 5 near misses; 8 module/package names';
});
await check('293 attributes',()=>{
  const frame=(...frames)=>parseJvm(klass({methods:[member({nested:frames.map(f=>attr(8,f))})]}));
  for(const data of [[0,1,0],[0,1,64,7,0,2],[0,1,255,0,0,0,0,0,0]])assert.doesNotThrow(()=>frame(data));
  for(const data of [[0,1,64,7,0,1],[0,1,64,8,0,1],[0,1,128],[0,1,64,9],[0,1,64],[0,0,0]]) {
    assert.throws(()=>frame(data),/jvm-(invalid|truncated)-stack-map/);
  }
  assert.throws(()=>frame([0,0],[0,0]),/jvm-duplicate-stack-map/);
  const condy=index=>klass({extras:[utf('BootstrapMethods'),entry(12,5,6),entry(10,2,10),[15,6,...u2(11)],utf('value'),utf('I'),entry(12,13,14),entry(17,0,15),[3,...u4(19)]],attrs:[attr(9,[0,1,0,12,0,1,0,index])]});
  assert.equal(parseJvm(condy(17)).thisClassName,'Widget');
  assert.throws(()=>parseJvm(condy(16)),/jvm-cyclic-constant-dynamic/);
  return '3 accepted frames, 6 malformed and duplicate rejected; acyclic vs cyclic dynamic constant';
});
await check('294',async()=>{
  const errors=async(bytes,opt)=> (await lift(bytes,opt)).report.errors.map(e=>e.code);
  const facts=async(bytes,opt)=> (await lift(bytes,opt)).report.verifierFacts.map(f=>f.checked);
  assert.deepEqual(await facts([0xb1],{flags:0x29}),[true,true]);
  assert.ok((await errors([0x57,0xb1],{flags:0x29})).includes('jvm-stack-underflow'));
  for(const [code,reason] of [[[9,0x57],'pop-category2-invalid'],[[9,0x59],'dup-category2-invalid'],[[3,0x58],'pop2-shape-invalid']]) {
    assert.ok((await errors([...code,0xb1])).includes('jvm-'+reason));
  }
  assert.deepEqual(await errors([9,0x58,0xb1]),[]);
  assert.deepEqual(await facts([0xaa]),[false,false]);
  assert.deepEqual(await facts([0xbb,0,2,0x57,0xb1]),[true,false]);
  for (const bytes of [[0xa8,0,3,0xb1],[0xa9,0,0xb1],[0xc9,0,0,0,5,0xb1],[0xc4,0xa9,0,0]]) {
    for(const major of [50,51]) assert.equal((await errors(bytes,{major})).includes('jvm-jsr-ret-forbidden'),major===51);
  }
  const catches=[[0,0,0,1,0,1,0,0]];
  assert.deepEqual(await errors([0xb1,0x57,0xb1],{stack:1,catches}),[]);
  assert.ok((await errors([0xb1,0x57,0xb1],{stack:0,catches})).includes('jvm-max-stack-exceeded'));
  assert.ok((await errors([0xb1,0x57,0x57,0xb1],{stack:1,catches})).includes('jvm-stack-underflow'));
  return 'sync monitor, category 2, malformed vs partial facts, versioned jsr/ret including wide, handler entry bounds';
});

