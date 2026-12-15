import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
const load = (file) => import(pathToFileURL(resolve('js/targets/architecture',file)));
const {parseOperands}=await load('../../arm64.js');
const {liftArm64MachineEffects:lift}=await load('arm64/effects/index.js');
const {liftArm64eEffects:liftE}=await load('arm64e/effects.js');
const {normalizeArm64Prologue:norm}=await load('arm64/hexsig-norm.js');
const {MiniArm64Emu,runMiniArm64EmuWasm:wasm}=await load('arm64/mini-arm64-emu.js');
function ins(mnemonic,operands='',extra={}) {
  return {instructionId:'arm-test',mode:'a64',origin:{instructionIds:['arm-test']},mnemonic,operands,opStr:operands,ops:parseOperands(operands),...extra};
}
function check(name,run) {
  try { console.log(name,'ok',run()); } catch(e) { console.error(name,'failed',e);process.exitCode=1; }
}
const isExact=(b)=>['exact','exact-with-intrinsic'].includes(b?.completeness);
const btWrites=b=>b.operations.filter(o=>o.kind==='register-write'&&o.register?.registerId==='pstate.btype');
const {decorateArm64BtiGuardedPageEffects:decorate}=await load('arm64/effects/bti-guard-state.js');
check('354',()=>{
  for (const flag of [{featBti:false,hasBti:true},{hasBti:false}]) {
    for (const o of ['','c','j','jc','invalid']) {
      const b=lift(ins('bti',o),{...flag,btiGuardedPage:'guarded',incomingBtype:3});
      if (o==='invalid') {assert.equal(b.completeness,'partial');continue;}
      assert.equal(b.completeness,'exact');
      assert.equal(b.metadata.btiCheck,'disabled-by-feat-bti');
      assert.equal(b.possibleFaults.length,0);
      assert.equal(btWrites(b).length,1);
      assert.equal(b.operations.length,1);
      assert.equal(btWrites(b)[0].metadata.architecturalValue,0);
    }
  }
  for (const m of ['eret','eretaa','eretab']) {
    const i=ins(m,'',{mode:m==='eret'?'a64':'arm64e'});
    const bundle=m==='eret'?lift(i):liftE(i);
    assert.equal(btWrites(decorate(i,bundle,{})).length,0);
  }
  return 'BTI 8 absent-feature + 2 malformed + 3 exception returns';
});
check('355',()=>{
  let n=0;
  for (const [code,suffix] of 'eq ne cs/hs cc/lo mi pl vs vc hi ls ge lt gt le al nv'.split(' ').entries()) {
    for(const name of suffix.split('/')) for(const op of ['b','bc']) {
      const word=0x20|(op==='bc'?16:0)|code;
      for (const delta of [0,1,16,32]) {
        const b=lift(ins(op+'.'+name,'#0x4004',{address:0x4000n,branchTarget:0x4004n,rawBytes:[word^delta,0,0,84]}));
        assert.equal(b.completeness,delta?'partial':'exact',op+'.'+name+':'+delta);
        if (!delta) assert.equal(b.controlEffect.target.value,'16388');
        ++n;
      }
    }
  }
  return n+' B/BC condition, kind and target checks';
});
check('356',()=>{
  let n=0;
  for(const [kind,lanes] of [['b',16],['h',8],['s',4],['d',2]]) {
    for(const i of [0,lanes-1]) for (const r of ['x5','w5']) {
      const lane='v9.'+kind+'['+i+']';
      const move=lift(ins('mov',r+', '+lane));
      const match=(kind==='s'&&r==='w5')||(kind==='d'&&r==='x5');
      assert.equal(isExact(move),match,'mov '+r+', '+lane);
      const fm=lift(ins('fmov',lane+', '+r));
      assert.equal(fm.completeness,match&&kind==='d'&&i===1?'exact-with-intrinsic':'partial',lane+', '+r);
      if(isExact(fm)) {
        const w=fm.operations.find(o=>o.kind==='register-write'&&o.register.registerId==='v9');
        assert.equal(w.metadata.laneWritten,1);
        assert.equal(w.metadata.destinationSemantics,'merge-selected-lane');
        assert.equal(w.register.widthBits,128);
        for(const reg of ['v9','x5']) assert.ok(fm.operations.some(o=>o.kind==='register-read'&&o.register.registerId===reg));
      }
      n+=2;
    }
  }
  return n+' lane width and merge tests';
});
check('357',()=>{
  let n=0;
  // Inputs at this owner use encoded CRm, not the assembler's selector-stripped low bit.
  for(const [key,lo,hi] of [['daifset',0,15],['daifclr',0,15],['svcrsm',2,3],['svcrza',4,5],['svcrsmza',6,7]]) {
    for(let i=-1;i<=16;i++) {
      const b=lift(ins('msr',key+', #'+i));
      assert.equal(isExact(b),i>=lo&&i<=hi,key+' '+i);n++;
    }
    for(const b of [lift(ins('mrs','x0, '+key)),lift(ins('msr',key+', x0'))]) {
      assert.equal(b.completeness,'partial');
      assert.equal(b.operations.some(o=>['register-write','intrinsic'].includes(o.kind)),false);n++;
    }
  }
  for(const i of [0,1]) assert.equal(lift(ins('msr','svcrm, #'+i)).completeness,'partial');
  for(const i of ['svcr','spsel','nzcv']) for(const b of [lift(ins('mrs','x7, '+i)),lift(ins('msr',i+', x8'))]) assert.ok(isExact(b));
  return n+' CRm/register boundaries, 2 reserved immediate and 6 register controls';
});
check('358',()=>{
  let n=0;
  function examine(word,cleared=0,mask=0xffffffff,version=2) {
    const bytes=Buffer.alloc(4);bytes.writeUInt32LE(word>>>0);
    const a=norm(bytes,{tailOnly:true,adrpRegMask:0x7fffffff,normalizerVersion:version});
    assert.equal(a.adrpRegMask,0x7fffffff&~cleared,word.toString(16));
    assert.equal(Buffer.from(a.mask).readUInt32LE(0),mask,word.toString(16));
    assert.equal(Buffer.from(a.pattern).readUInt32LE(0),(word&mask)>>>0);
    n++;
  }
  examine(0x14000002,0,0xfc000000);examine(0x94000002,0x4007ffff,0xfc000000);examine(0xd63f00a0,0x4007ffff);
  for (const w of [0x18000002,0x58000002,0x98000002,0xd8000002,0x5c000002]) {
    examine(w,(w===0x5c000002||w===0xd8000002)?0:4,0xff00001f);
  }
  for(const w of [0x91001462,0x91401462]) examine(w,4,0xff8003ff);
  for (const [op,clear] of [[0xf9400062,4],[0xb9800062,4],[0xfd400062,0],[0xf9800062,0],[0xf9000062,0]]) examine(op,clear,0xffc003ff);
  for(const mode of [0,1,2,3]) for(const fp of [0,1]) for(const load of [0,1]) {
    const pair=0xa8001062|(mode<<23)|(fp<<26)|(load<<22);
    examine(pair,(!fp&&load?20:0)|(mode%2?8:0));
    const single=0xf8000062|(mode<<10)|(fp<<26)|(load<<22);
    examine(single,(!fp&&load?4:0)|(mode%2?8:0));
    examine(single,!fp&&load?4:0,0xffffffff,1);
  }
  examine(0xf8646862,4);examine(0xf8246862,0);
  return n+' normalizer register-kill and displacement masks';
});
check('359a',()=>{
  for(const post of [false,true]) {
    const bytes=new Uint8Array(48),dv=new DataView(bytes.buffer);
    dv.setUint32(0,post?0x0cdf7c20:0x0c407c20,true);
    dv.setUint32(4,0xd65f03c0,true);
    dv.setBigUint64(32,0x931401253543197bn,true);
    const e=new MiniArm64Emu([{va:0x10000n,bytes}],[],{entryVa:0x10000n,maxSteps:8,initialRegs:{1:0x10020n}});
    e.run();assert.equal(e.gpr[1],post?0x10028n:0x10020n);
    assert.deepEqual([...e.getVec(0)],[...bytes.slice(32,40),...new Array(8).fill(0)]);
  }
  for (const [mul,expected] of [[0n,0x7ff8000000000000n],[0x3ff0000000000000n,0x7ff8000000001234n]]) {
    const bytes=new Uint8Array(56),dv=new DataView(bytes.buffer);
    [0x5c000101,0x5c000122,0x5c000143,0x1f420c20,0x9e660000,0xd65f03c0].forEach((w,i)=>dv.setUint32(i*4,w,true));
    dv.setBigUint64(32,0x7ff0000000000000n,true);dv.setBigUint64(40,mul,true);dv.setBigUint64(48,0x7ff8000000001234n,true);
    const e=new MiniArm64Emu([{va:0x10000n,bytes}],[],{entryVa:0x10000n,maxSteps:16});
    e.run();assert.equal(e.gpr[0],expected);
  }
  return 'LD1 .1D unindexed/post and FPMulAdd invalid/ordinary qNaN';
});
check('359b',()=>{
  const calls=[];
  const ex={memory:new WebAssembly.Memory({initial:2}),hex_deobf_scratch_ptr:()=>0,hex_deobf_scratch_size:()=>131072,
    hex_arm64_emu_init:()=>0,hex_arm64_emu_run:()=>calls.push('run')};
  const run=cfg=>wasm(Uint8Array.from([0xc0,0x03,0x5f,0xd6]),{wasmExports:ex,...cfg});
  assert.equal(run({flags:4,arg0Val:0n}),null);
  assert.equal(run({initialRegs:{8:1n<<64n}}),null);
  assert.deepEqual(calls,[]);
  assert.equal(run({initialRegs:{0:4n}}).x0,4n);
  ex.hex_arm64_emu_set_gpr_init_mask=(_p,mask)=>calls.push(mask);
  const out=run({flags:4,arg0Val:0n,initialRegs:{2:14n,30:0n,31:800n}});
  assert.deepEqual(calls,['run',0xc0000005,'run']);assert.equal(out.x0,0n);assert.equal(out.sp,800n);
  return '4 explicit-zero seed and legacy adapter checks';
});
check('360/361',()=>{
  let n=0;
  for (const [m,good,bad] of [
    ...['pacia','pacib','autia','autib','pacda','pacdb','autda','autdb'].map(m=>[m,['x2, sp','x2, x8'],['x2','sp, x4','x2, xzr','x2, x4, x7']]),
    ...['paciasp','autiasp','pacibsp','autibsp','xpaclri'].map(m=>[m,[''],['x0','x0, x1']]),
    ...['xpaci','xpacd','paciza','autizb'].map(m=>[m,['x9'],['','sp','x4, x3']]),
    ['pacga',['x1, x2, x3','x1, x2, sp'],['sp, x2, x3','x1, sp, x3','x1, x2, xzr','x1, x2','x1, x2, x3, x4']]
  ]) {
    for(const o of [...good,...bad]) {
      const b=liftE(ins(m,o,{mode:'arm64e'}));
      assert.equal(b?.completeness,good.includes(o)?'exact-with-intrinsic':'partial',m+' '+o);
      if (!good.includes(o)) assert.ok(!b.operations.some(o=>o.kind==='intrinsic'||o.kind==='register-write'));
      n++;
    }
  }
  return n+' explicit, implicit, strip, PACGA count and SP/ZR controls';
});
