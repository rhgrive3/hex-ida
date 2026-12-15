import test from 'node:test';
import assert from 'node:assert/strict';
import {fingerprintBinarySdk as fp, compareVersionStr} from '../../js/analysis/types/core/sdk-fingerprint.js';
import {recoverStructLayout as layout, OBS_FLAGS as F, OBS_TYPE_HINT as T} from '../../js/analysis/types/core/struct-recovery.js';

test('149 no false platform or empty-array precedence; malformed metadata is skipped',()=>{
  for (const [input,target] of [['unwind','unknown'],['radios','unknown'],['driverkit','driverkit'],['bridgeos','bridgeos'],
    ['mac-catalyst','mac-catalyst'],['tvOS-simulator','tvos-simulator'],['win64','windows'],['freebsd','freebsd']]) {
    assert.equal(fp({platform:input}).platform,target,input);
  }
  assert.equal(fp(null).format,'unknown');
  assert.equal(fp({dylibs:[],loadCommands:[],dtNeeded:['x.so']}).format,'elf');
  assert.equal(fp({loadCommands:[],elfNotes:[],dlls:['a.dll']}).format,'pe');
  const r=fp({dylibs:[{name:7},{name:42,path:'Good'}],dylibVersions:{x:null,y:0}});
  assert.deepEqual(r.dylibs,['Good']);
  assert.deepEqual(Object.keys(r.dylibVersions),[]);
  for(const candidate of [-1,0,2.5,'not-a-version']) {
    assert.equal(fp({androidApiLevel:candidate}).androidApiLevel,null);
    assert.equal(fp({elfNotes:[{apiLevel:candidate}]}).androidApiLevel,null);
  }
  assert.equal(fp({elfNotes:[{apiLevel:'34'}]}).androidApiLevel,34);
});

test('150 mutually exclusive libc hints, framework inference and prefixed version ordering',()=>{
  const records=[
    [{dtNeeded:['libc.so.6'],ptInterp:'/lib/ld-musl-arm.so.1'},'musl'],
    [{dtNeeded:['libc.so'],ptInterp:'/system/bin/linker64',elfNotes:['GNU']},'bionic'],
    [{dtNeeded:['libc.so.6'],ptInterp:'/lib/ld-linux.so.2'},'glibc'],
  ];
  for(const [meta,family] of records){
    const r=fp(meta);
    assert.equal(r.libc,family);
    assert.deepEqual(r.hints.filter(h=>['musl','glibc','bionic'].includes(h)),[family]);
  }
  assert.ok(!fp({dtNeeded:['libc.so']}).hints.includes('glibc'));
  for (const lib of ['MobileCoreServices','CoreTelephony']) assert.equal(fp({dylibs:[lib]}).platform,'ios');
  assert.equal(fp({dylibs:['/System/Library/Frameworks/Cocoa.framework/Cocoa']}).platform,'macos');
  assert.equal(compareVersionStr(' SDK 12.1','v9.20'),1);
  assert.equal(compareVersionStr('GLIBC_2.4','2.4.0'),0);
});

test('151 Apple aliases, legacy LC_MIN, PE runtime names, Android APEX, and bounded UE tokens',()=>{
  for(const [input,target] of [['appletvsimulator','tvos-simulator'],['watchsimulator','watchos-simulator'],
    ['xros','visionos'],['mac-catalyst','mac-catalyst']]){
    const r=fp({platform:input});assert.equal(r.platform,target);assert.equal(r.libc,'libSystem');
  }
  for(const [lib,target] of [['TVUIKit','tvos'],['WatchKit','watchos']]){
    assert.equal(fp({dylibs:[lib]}).platform,target);
    const r=fp({loadCommands:[{cmd:'LC_VERSION_MIN_'+target.toUpperCase(),version:0x0c0301,sdk:0x100300}]});
    assert.deepEqual([r.platform,r.minOsVersion,r.sdkVersion],[target,'12.3.1','16.3']);
  }
  assert.equal(fp({platform:'pe'}).platform,'windows');
  assert.equal(fp({format:'pe',dlls:[{name:'UCRTBASE.dll'},{path:'kernel32.dll'}]}).libc,'ucrt');
  assert.equal(fp({format:'pe',dlls:['MSVCRT.dll']}).libc,'msvcrt');
  const a=fp({format:'elf',ptInterp:'/apex/com.android.runtime/bin/linker64',dtNeeded:['libc.so.6']});
  assert.equal(a.libc,'bionic');
  assert.ok(a.hints.includes('bionic')&&!a.hints.includes('glibc'));
  assert.equal(fp({strings:['VALUE4']}).hints.includes('unreal'),false);
  assert.ok(fp({strings:['engine: UE5 / client']}).hints.includes('unreal'));
});

const obs = (w,extra={})=>({offset:0,accessWidth:w,...extra});
test('155 align wide fields and overlapping unions to 16, byte arrays to 1, reject nonfinite coordinates',()=>{
  const union = [obs(16,{typeHint:T.SIMD}),obs(4,{offset:4,typeHint:T.INT}),obs(1,{offset:16})];
  for (const set of [union,[union[0],union[2]]]) {
    const r=layout(set,{archPtrBytes:8});assert.equal(r.alignment,16);assert.equal(r.byteSize,32);
    assert.equal(layout(set,{packed:true}).byteSize,17);
  }
  assert.equal(layout([obs(3)]).alignment,1);
  assert.equal(layout([obs(NaN),obs(Infinity),obs(1,{offset:NaN})]).stats.acceptedObservations,0);
  assert.equal(layout([obs(4,{bfLsb:NaN,bfWidth:1})]).members[0].bitfields,null);
});

test('156 neutral copy cannot flip signedness; preserve integer sections only and unique union names',()=>{
  assert.equal(layout([obs(1.5),obs(2,{offset:0.5})]).stats.acceptedObservations,0);
  assert.equal(layout([obs(3)]).alignment,1);
  const signed=obs(4,{typeHint:T.INT});
  const neutral=obs(4,{typeHint:T.UINT,obsFlags:F.IS_NEUTRAL_COPY|F.UNSIGNED_EV});
  assert.equal(layout([signed,neutral,neutral]).members[0].type,'int32_t');
  for(const extra of [{typeHint:T.FLOAT},{bfLsb:1.5},{bfWidth:1.5}]) {
    assert.equal(layout([obs(4,{bfLsb:1,bfWidth:3,...extra})]).members[0].bitfields,null);
  }
  const overlap=layout([obs(8,{nameHint:'v'}),obs(4,{nameHint:'v'}),obs(2,{nameHint:'v'})]).members[0];
  assert.equal(overlap.variants.length,3);
  assert.equal(new Set(overlap.variants.map(v=>v.name)).size,3);
});

test('156 neutral copies count as bitfield evidence, not unsigned votes', () => {
  const bitfield = {bfLsb:1, bfWidth:3};
  const signed = obs(4,{...bitfield,typeHint:T.INT,obsFlags:F.SIGNED_EV});
  for (const neutral of [true,false]) {
    const other = obs(4,{...bitfield,typeHint:T.UINT,
      obsFlags:F.UNSIGNED_EV | (neutral ? F.IS_NEUTRAL_COPY : 0)});
    const [member] = layout([signed,other,other]).members;
    assert.equal(member.kind,'bitfield_group');
    assert.equal(member.bitfields.length,1);
    const [field] = member.bitfields;
    assert.deepEqual([field.lsb,field.width,field.evidenceCount],[1,3,3]);
    assert.equal(field.signed,neutral);
  }
});
