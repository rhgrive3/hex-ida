import test from 'node:test';
import assert from 'node:assert/strict';
import { fingerprintBinarySdk } from '../js/analysis/types/core/sdk-fingerprint.js';
import { scorePackAgainstFingerprint, matchSdkPacks } from '../js/analysis/types/core/sdk-matcher.js';

  const fp = (dlls) => fingerprintBinarySdk({ format:'pe', arch:'x86_64', dlls });
  const pack = { id:'msvcrt-control', category:'runtime', matchRules:{ platforms:['windows'], libc:'msvcrt', dylibs:['msvcrt.dll'] } };
  const original = scorePackAgainstFingerprint(pack, fp(['msvcrt.dll']));
  assert.equal(original.qualified, true);
  for (const name of ['myucrtbase.dll','ucrtbase.dll.backup','my-api-ms-win-crt-runtime-l1-1-0.dll','ucrtbase-helper.dll','C:/ucrtbase.dll/other.dll']) {
    const candidate = fp(['msvcrt.dll',name]);
    assert.equal(candidate.libc,'msvcrt',name);
    assert.equal(scorePackAgainstFingerprint(pack,candidate).score,original.score,name);
  }
  for (const name of ['UCRTBASE.DLL','ucrtbased.dll','C:/Windows/System32/api-ms-win-crt-runtime-l1-1-0.dll']) {
    assert.equal(fp(['msvcrt.dll',name]).libc,'ucrt',name);
  }
  assert.equal(fp(['C:/Windows/System32/VCRUNTIME140_1.DLL']).libc,'msvcrt');
  assert.equal(fp(['mymsvcrt.dll','vcruntime-helper.dll']).libc,'');

console.log('Windows CRT fingerprint regression: PASS');

const score = scorePackAgainstFingerprint;
const target = {platform:'linux', arch:'arm64', libc:'musl', sdkVersion:'9.1', dylibs:['/usr/lib/libA.so.6'], hints:['engine']};
const engine = (id, opts={}) => ({id, category:'engine', matchRules:{hints:['engine']}, ...opts});
const ids = (packs, cap=8) => matchSdkPacks(target,packs,{maxPacks:cap}).selected.map(x=>x.pack.id);

test('#9993 152 platform mismatch, stable own source priority and future tie break',()=>{
  const alien = engine('ios',{matchRules:{platforms:['ios'],hints:['engine']}});
  assert.equal(score(alien,target).qualified,false);
  const packs=[engine('a',{source:'toString'}),engine('far',{sdkVersion:'12'}),engine('near',{sdkVersion:'10'})];
  assert.deepEqual(ids([null,...packs]),['near','far','a']);
  assert.deepEqual(ids(packs.slice().reverse()),['near','far','a']);
  assert.deepEqual(ids([engine('cycle',{requires:['b']}),{id:'b',requires:['cycle']}]),[]);
  assert.deepEqual(ids([engine('broken',{requires:['common','missing']}),{id:'common'}]),[]);
  assert.deepEqual(ids([engine('too-big',{requires:['common']}),{id:'common'}],1),[]);
});

test('#9993 152 valid entries alone participate, even with a missing catalog',()=>{
  assert.deepEqual(ids(null),[]);
  assert.deepEqual(ids([null,42,{},engine(''),engine('valid')]),['valid']);
});

test('#9993 153 reject incompatible dependencies without losing the next viable root',()=>{
  for(const p of [{arch:'amd64'},{matchRules:{platforms:['ios']}},{matchRules:{libc:'glibc'}}]){
    const dep={id:'dep',...p};
    assert.equal(score(dep,target).incompatible,true);
    assert.deepEqual(ids([engine('a',{requires:['dep']}),dep,engine('z')]),['z']);
  }
  for (const [arch,alias] of [['aarch64','arm64e'],['amd64','x64'],['i686','x86']]) {
    assert.ok(score(engine('p',{arch}),{...target,arch:alias}).qualified);
  }
  const result=matchSdkPacks(target,[engine('r',{requires:['d']}),{id:'d'}]);
  assert.equal(result.selected.find(s=>s.pack.id==='d').addedViaRequires,true);
});

test('#9993 154 both arch lists, simulator fallback, framework and dylib boundaries',()=>{
  assert.equal(score(engine('p',{archs:['x64'],matchRules:{archs:[],hints:['engine']}}),target).qualified,false);
  assert.equal(score(engine('p',{archs:['arm64'],matchRules:{archs:['x64'],hints:['engine']}}),target).qualified,true);
  for(const platform of ['tvos','watchos','visionos']){
    assert.equal(score({platforms:[platform]}, {...target,platform:platform+'-simulator'}).breakdown.platform,220);
  }
  for(const [lib,expected] of [['/usr/lib/libA.so.6',300],['/a/libA.framework/Versions/A/data',300],['/lib/myLibA.so',0],['/lib/libA2.so',0]]) {
    const r=score({matchRules:{dylibs:['libA']}},{...target,dylibs:[lib]});
    assert.equal(r.breakdown.dylib,expected,lib);
  }
});

test('#9993 154 SDK ordering is transitive across absent, above, below and matchRules versions',()=>{
  const packs=[engine('absent'),engine('hi',{sdkVersion:'11'}),engine('low',{sdkVersion:'7.5'}),
    engine('newer',{matchRules:{hints:['engine'],sdkVersion:'9.0'}}),engine('future',{sdkVersion:'10'})];
  for(let i=0;i<packs.length;i++){
    assert.deepEqual(ids(packs),['newer','low','future','hi','absent']);
    packs.push(packs.shift());
  }
});

test('#9993 154 a dependency cannot conflict with any ancestor; unrelated candidates still qualify',()=>{
  for(const reverse of [true,false]){
    const a=engine('a',{requires:['bridge'],conflicts:reverse?[]:['leaf']});
    const bridge={id:'bridge',requires:['leaf']};
    const leaf={id:'leaf',conflicts:reverse?['a']:[]};
    assert.deepEqual(ids([a,bridge,leaf,engine('z')]),['z']);
    assert.deepEqual(ids([a,bridge,leaf,engine('z',{requires:['leaf']})]),['z','leaf']);
  }
  assert.deepEqual(ids([engine('r',{requires:[1]}),{id:1}]),[]);
  const siblings=[engine('a',{requires:['b','c']}),{id:'b'},{id:'c',conflicts:['b']}];
  assert.deepEqual(ids(siblings),[]);
});
test('#9993 152 first matching definition and bounds agree for scoring and dependency selection',()=>{
  const child={id:'x',arch:'x64'};
  assert.deepEqual(ids([engine('a',{requires:['x']}),child,engine('x'),engine('z')]),['z']);
  const chain=Array.from({length:10000},(_,i)=>({id:'r'+i,requires:['r'+(i+1)]}));
  assert.deepEqual(ids([engine('a',{requires:['r0']}),...chain,engine('z')],2),['z']);
  assert.deepEqual(ids([engine('bad',{requires:'r'}),{id:'r'}]),[]);
});

test('#9993 154 shared subgraphs count once and an over-capacity plan leaves no orphan pins',()=>{
  const chain=[engine('root',{requires:['left','right']}),{id:'left',requires:['d']},{id:'right',requires:['d']},{id:'d'}];
  assert.deepEqual(ids(chain,3),[]);
  assert.deepEqual(ids(chain,4),['root','d','left','right']);
});
