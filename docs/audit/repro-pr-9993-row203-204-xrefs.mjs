// PR #9993 differential replay; only read-only constant/table display metadata.
// The historical modules use the same current arm64-insn-bits dependency.
import assert from 'node:assert/strict';
import {withHistoricalModule,liveModule} from './pr-9993-J3-base-loader.mjs';
const path = 'js/analysis/wasm-xref-linker.js';

function read(m,textVa,reg,op,viaAdd) {
  const page = textVa+0x10000n;
  const words = [0x90000080|reg,op]; // ADRP followed by a normal load/store or transfer
  if (viaAdd) words.push(0x91000003|(0x120<<10)|(reg<<5));
  const codeBytes = new Uint8Array(words.length*4);
  const dv = new DataView(codeBytes.buffer);
  words.forEach((w,i) => dv.setUint32(i*4,w,true));
  const offsets = viaAdd ? [0x120n] : [-8n,0n,8n];
  const result = m.linkWasmStructuralHints({
    textVa,codeBytes,functions:[{start:textVa,end:textVa+BigInt(codeBytes.length),name:'readTable'}],
    constTables:offsets.map(delta => ({va:page+delta,byteLen:8,kind:2,elementCount:1,elemSize:8,stride:8})),
  });
  assert.equal(result.stats.scannedInsns,words.length);
  const linked = Object.values(result.byFunction).flatMap(fn => fn.constTableRefs.map(hit => hit.tableVa-page));
  assert.equal(linked.length,result.stats.constTableLinks);
  return linked;
}

function check(m,mode) {
  const live = mode === 'live';
  const b7 = mode === 'b7src';
  const hasWriteback = live || b7 || mode === 'b8src';
  const limit = 2n**53n;
  for (const end of [0x1030n,limit-1n,limit+1n]) {
    const functions = m.normalizeFunctions([{start:0x1000n,end},{start:0x1010n,end:0x1020n}]);
    assert.equal(functions[0].end,end);
    const meta = functions[Symbol.for('hex.normalizedFunctions')];
    assert.equal(meta.safe53,end < limit || (!b7 && !live));
    if (end > limit && meta.safe53) assert.notEqual(BigInt(meta.endsNum[0]),end);
  }
  const low=0x10000n,high=limit+low;
  let samples=0;
  for (const text of [low,high]) {
    const numeric = text === low;
    for (const [op,delta,idx] of [
      [0xf8408500,8n,'post'],[0xf85f8500,-8n,'post'],
      [0xf8408d00,8n,'pre'],[0xf85f8d00,-8n,'pre'],
      [0xf9400500,8n,'unsigned'],[0xf85f8100,-8n,'unscaled'],
      [0xf8008500,8n,'store'],[0xf8008d00,8n,'store'],
    ]) {
      // B7 source saw the updated base for post-index. Neither the B4/B8-era
      // negative-displacement filter nor that address is a correct hit.
      const supported = !numeric || b7 || live || idx==='unsigned' || idx==='unscaled';
      const readAddress = live && idx==='post' ? 0n : delta;
      const visible = idx!=='store' && supported && (live || delta>=0n);
      assert.deepEqual(read(m,text,8,op,false),visible ? [readAddress] : [],mode+' '+op.toString(16));
      ++samples;
    }
    for (const [op,clobbers] of [
      [0xd61f0000,true], [0xd63f0000,true], [0xd65f03c0,true], [0x14000001,true],
      [0x54000040,false], [0xd503201f,false],
    ]) {
      assert.deepEqual(read(m,text,8,op,true),clobbers?[]:[0x120n]);
      ++samples;
    }
    // The active page is independently assigned to base (8), rt (0), rt2 (1)
    // and unrelated (9); single/pair, GP/FP, load/store, +/-writeback.
    for (const pair of [false,true]) for (const fp of [false,true])
      for (const load of [false,true]) for (const ix of [0,1,2,3]) {
        const writeback = ix===1 || ix===3;
        const access = pair ? 0xa8010500|(ix<<23)
          : (ix===2 ? 0xf9000500 : 0xf8008100|(ix<<10));
        const op = (access | (fp?1<<26:0) | (load?1<<22:0))>>>0;
        for (const reg of [8,0,1,9]) {
          const writesBase = reg===8 && writeback && (!numeric || hasWriteback);
          const writesDest = !fp && load && (reg===0 || (pair && reg===1)) &&
            (!numeric || hasWriteback || !writeback || pair);
          assert.deepEqual(read(m,text,reg,op,true),writesBase||writesDest?[]:[0x120n],
            [mode,text,op.toString(16),reg].join(':'));
          ++samples;
        }
      }
    // Additional GP/structured load variants introduced in B7.
    for (const [op,dst] of [[0xf8bfc100,0],[0xd9400100,0],[0x4cdf7100,8],[0x4ddf0100,8]]) {
      for (const reg of [8,0,9]) {
        const killed = reg===dst && (!numeric || live || b7);
        assert.deepEqual(read(m,text,reg,op,true),killed?[]:[0x120n],[mode,op.toString(16),reg].join(':'));
        ++samples;
      }
    }
  }
  console.log(mode,'range controls=3 public-linker trials='+samples);
}
for (const [mode,ref] of [['b7base','64aa023df'],['b7src','53890d15dd9f'],['b8base','7fd4d3082'],['b8src','bdb70d2b81c6']]) {
  await withHistoricalModule(ref,path,m=>check(m,mode));
}
check(await liveModule(path),'live');
