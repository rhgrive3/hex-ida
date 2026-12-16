// #9993/B8. Synthetic metadata only, no executable image. Compare the public
// JS fallback historically and independently verify the current embedded WASM.
import assert from 'node:assert/strict';
import {withHistoricalModule,liveModule} from './pr-9993-J3-base-loader.mjs';
const path='js/analysis/wasm-vtable-scanner.js';
function fixture(encoding, slots, withHeader = true, ptrSize = 8, start = 0) {
  const imageBase=ptrSize===8?0x104000000n:0x400000n;
  const textLo=imageBase+0x2000n, textHi=textLo+0x1000n, dataVa=imageBase+0x7000n;
  const opts={textLo,textHi,ptrSize};
  const w=encoding==='relative32'?4:ptrSize;
  if(encoding==='chained_offset') opts.imageBase=imageBase;
  if(encoding==='relative32') opts.dataVa=dataVa;
  const begin=start+(withHeader?2*w:0);
  const bytes=new Uint8Array(begin+w*slots.length);
  const view = new DataView(bytes.buffer);
  const put=(off,val)=>w===4?view.setUint32(off,Number(val),true):view.setBigUint64(off,val,true);
  const encode=(off,va)=>encoding==='relative32'?va-dataVa-BigInt(off):
    encoding==='chained_offset'?va-imageBase:va;
  const rttiVa=imageBase+0x5000n;
  if(withHeader) {
    put(start,-16n);
    put(start+w,encode(start+w,rttiVa));
  }
  for(let i=0;i<slots.length;++i) {
    const off=begin+i*w;
    const v=slots[i];
    put(off,v==='0'?0n:v==='b'?(1n<<63n)+5n:encode(off,textLo+BigInt(16*(i+1))));
  }
  return {bytes,opts,begin,rttiVa};
}
function verify(m, label) {
  const counts={tables:0,empty:0,cases:0};
  const expectBefore = label==='base';
  const engine = label==='wasm' ? 'wasm' : 'js';
  for(const [encoding,ptrSize] of [['absolute',4],['absolute',8],['relative32',8],
    ['relative32',4],['chained_offset',8]]) {
    const w=encoding==='relative32'?4:ptrSize;
    for(const start of [0,32,88,144]) {
      const pairs=[
        [true,'aa',2,0], [true,'aaa',3,3], [true,'aa0',2,0],
        [true,'a0a',3,0], [true,'a0aa',4,0], [true,'a00a',0,0],
        [false,'aa',0,0], [false,'a0a',0,0], [false,'aaa',3,3],
      ];
      if(encoding==='chained_offset') {
        for (const n of [1,2,5,8,9]) pairs.push([false,'a'+'b'.repeat(n)+'a',n>8?0:n+2,0]);
        pairs.push([true,'aaab',3,3],[true,'ab0a',0,0]);
      }
      for(const [header,slots,count,old] of pairs) {
        const {bytes,opts,begin,rttiVa}=fixture(encoding,slots,header,ptrSize,start);
        const result=m.scanVtables(bytes,{...opts,engine});
        assert.equal(result.engine,engine);
        assert.equal(result.truncated,false);
        const n=expectBefore?old:count;
        const expected=n?[{vtableOff:begin,entryCount:n,offsetToTop:header?-16:0,
          hasRtti:header,pacStripped:false,rttiVa:header?rttiVa:0n,firstFnVa:opts.textLo+16n,
          flags:(encoding==='relative32'?8:encoding==='chained_offset'?4:0)|Number(header),encoding}]:[];
        assert.deepEqual(result.vtables,expected,[label,encoding,w,header,slots,start].join('/'));
        counts[n?'tables':'empty']++; counts.cases++;
      }
    }
  }
  // Option validation and current tiny-chunk handling, separately from raw display.
  const {bytes,opts}=fixture('relative32','aaa',false);
  const result=m.scanVtables(bytes,{...opts,engine,chunkSize:8});
  assert.equal(result.vtables.length,label==='source'?0:1);
  if(!expectBefore) for (const key of ['textLo','textHi','imageBase','dataVa'])
    for(const val of [-1n,1n<<64n]) {
      const r=m.scanVtables(bytes,{...opts,[key]:val,engine});
      assert.deepEqual(r.vtables,[]);
      assert.equal(r.truncated,false);
    }
  console.log(label,counts);
}
await withHistoricalModule('7fd4d3082',path,m=>verify(m,'base'));
await withHistoricalModule('bdb70d2b81c6',path,m=>verify(m,'source'));
const current=await liveModule(path);
verify(current,'live');
verify(current,'wasm');
