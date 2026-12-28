import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {closeFunctionOutput} from '../../js/decompiler/c-output-closure.js';
import {decompileEntry} from '../../tools/validation/phase8/decompile-corpus.mjs';

const cc = ['cc','gcc','clang'].find(c => spawnSync(c,['--version']).status === 0);
const vectors = [0n, 1n, -1n, 0x80000000800000808000800080808080n,
  0x7fffffff8000000180017fff0180ff7fn, 0x010203041122334499aabbccdeadbeefn];
function render(name, assembly, phase8Optimize) {
  const { result, failure }=decompileEntry({id:name, architectureId:'arm64', representation:'assembly',
    optimization:'O1',function:name,assembly},{phase8Optimize});
  assert.ok(result,failure);
  closeFunctionOutput(result);
  return result.pseudocode;
}
for (const phase8Optimize of [false,true]) test('lane NEG/SMOV computed from actual indexed source, optimize='+phase8Optimize,()=>{
  const functions=[], checks=[];
  for (const laneBits of [8,16,32]) for (const vectorBits of [64,128]) {
    const element={8:'b',16:'h',32:'s'}[laneBits], n=vectorBits/laneBits, arr=n+element;
    // Include an upper-half high lane and the boundary that would be lost by
    // a uint64_t helper or borrow leaking from a neighbouring lane.
    for (const index of new Set([0,n-1])) for (const to32 of (laneBits===32 ? [false] : [false,true])) {
      const name='lane_'+laneBits+'_'+vectorBits+'_'+index+'_'+Number(to32);
      const asm='ldr q0, [x0]\nneg v0.'+arr+', v0.'+arr+'\nsmov '+(to32?'w0':'x0')+', v0.'+element+'['+index+']\nret';
      const source=render(name,asm,phase8Optimize);
      assert.doesNotMatch(source,/\b(?:local|var)_\d+\b/);
      assert.doesNotMatch(source,/\bmemory_unknown\b/);
      assert.match(source, new RegExp('__hex_lane_'+laneBits+'_'+index+'\\('));
      functions.push(source);
      for(const seed of vectors) {
        const value=BigInt.asUintN(128,seed), lane=BigInt.asUintN(laneBits,value>>BigInt(index*laneBits));
        const want=BigInt.asUintN(to32?32:64,BigInt.asIntN(laneBits,-lane));
        const u64=v=>'0x'+BigInt.asUintN(64,v).toString(16)+'ULL';
        checks.push('{ unsigned __int128 vector = (((unsigned __int128)'+u64(value>>64n)+') << 64) | '+u64(value)+';'
          +' if (('+(to32?'uint32_t':'uint64_t')+')'+name+'((uintptr_t)&vector) != '+u64(want)+') return 1; }');
      }
    }
  }
  // A W result is zero-extended before any subsequent X use. Merely comparing
  // the low 32 bits of a returned W hides an incorrect C signed promotion.
  for (const [reg, element, lane, instr] of [
    ['w0','b',11,'smov'],['w0','h',5,'smov'],['x0','s',3,'smov'],
    ['w0','b',11,'umov'],['w0','h',5,'umov'],['w0','s',3,'umov'],
    ['w0','s',3,'mov'],['x0','d',1,'umov'],['x0','d',1,'mov'],
  ]) for (const follow of ['x','wadd','wlsr']){
    const name='follow_'+instr+'_'+reg+'_'+element+'_'+follow;
    const bits={b:8,h:16,s:32,d:64}[element], dst=reg==='w0'?32:64;
    const pre = element==='d'?'neg v6.2d,v6.2d\n':'';
    const assembly='ldr q6,[x0]\n'+pre+instr+' '+reg+',v6.'+element+'['+lane+']\n'
      +(follow==='wadd'?'add w0,w0,#1\n':follow==='wlsr'?'lsr w0,w0,#1\n':'')+'add x0,x0,#1\nret';
    const source=render(name,assembly,phase8Optimize);
    assert.doesNotMatch(source,/\b(?:local|var)_\d+\b/);
    functions.push(source);
    for (const seed of [...vectors, 0xffff00000000000000000000n]){
      const value=BigInt.asUintN(128,seed), raw=BigInt.asUintN(bits,value>>BigInt(lane*bits));
      const src=element==='d'?BigInt.asUintN(64,-raw):raw;
      const moved=BigInt.asUintN(dst,instr==='smov'?BigInt.asIntN(bits,src):src);
      const want=BigInt.asUintN(64,(follow==='wadd'?BigInt.asUintN(32,moved+1n):follow==='wlsr'?(BigInt.asUintN(32,moved)>>1n):moved)+1n);
      const u64=v=>'0x'+BigInt.asUintN(64,v).toString(16)+'ULL';
      checks.push('{ unsigned __int128 vector = (((unsigned __int128)'+u64(value>>64n)+') << 64) | '+u64(value)+';'
        +' if ((uint64_t)'+name+'((uintptr_t)&vector) != '+u64(want)+') return 2; }');
    }
  }
  if (!cc) return;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-signed-lanes-'));
  try {
    const exe=path.join(dir,'check');
    const program=functions.join('\n')+'\nint main(void){\n'+checks.join('\n')+'\nreturn 0;}\n';
    for(const flag of ['-O0','-O2']){
      const build=spawnSync(cc,['-std=gnu11',flag,'-Werror=implicit-function-declaration','-x','c','-o',exe,'-'],
        {input:program,encoding:'utf8'});
      assert.equal(build.status,0,build.stderr?.slice(0,2200));
      assert.equal(spawnSync(exe,[],{timeout:3000}).status,0);
    }
  } finally{fs.rmSync(dir,{force:true,recursive:true});}
});
