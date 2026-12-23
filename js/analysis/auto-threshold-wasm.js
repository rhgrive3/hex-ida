// @ts-check
import { MAX_CODE_BYTES } from './wasm-input-builder.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

// A 1 MiB scan window plus eight preceding instructions for boundary loops.
// A candidate is resolved separately so functionRange may call other engines.
const BLOCK=262144, HEADER=32, TAIL=22, PAGE=2048;
const validVa=x=>typeof x==='bigint' && x>=0n && x<=0xffffffffffffffffn;
const batch=(size,call)=>requireAutoBatch('auto_threshold','hex_auto_threshold',size,call);
const bytesOf=b=>new Uint8Array(b.buffer,b.byteOffset,b.byteLength);

function sectionsOf(sections) {
  const records=[];
  let length=0;
  for (const item of sections) {
    if (!validVa(item?.va) || !(item.bytes instanceof Uint8Array)) continue;
    const name=String(item.name);
    length+=4+Math.ceil(name.length/4);
    records.push({va:item.va,bytes:bytesOf(item.bytes),name});
  }
  const words=new Uint32Array(length), chars=new Uint8Array(words.buffer);
  let p=0;
  for (const {va,bytes,name} of records) {
    words.set([Number(va&0xffffffffn),Number(va>>32n),bytes.length,name.length],p);
    p+=4;
    for (let i=0;i<name.length;i++) {
      const c=name.charCodeAt(i);
      chars[p*4+i]=c===0x2028 || c===0x2029 ? 10 : Math.min(c,128);
    }
    p+=Math.ceil(name.length/4);
  }
  return {words,records};
}

function loops(code,start,skip,n) {
  const size=(HEADER+n+Math.floor(n/3)+1)*4;
  return batch(size,(scan,buffer,ptr)=>{
    new Uint8Array(buffer,ptr+HEADER*4,n*4).set(code.subarray(start*4,(start+n)*4));
    const used=scan(ptr,size,0,n,skip);
    if (used<0 || used>Math.floor(n/3)+1) return null;
    return new Uint32Array(buffer,ptr+4*(HEADER+n),used).slice();
  });
}

function resolve(code,state,metadata) {
  const {words,records}=metadata;
  const size=Math.max(1048576,4*HEADER+words.byteLength);
  return batch(size,(scan,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,HEADER);
    const bytes=new Uint8Array(buffer,ptr+HEADER*4,size-HEADER*4);
    data.set(state);
    bytes.set(code.subarray(4*state[7],4*(state[7]+TAIL)));
    let status=scan(ptr,size,1,0,0);
    while (status===1) {
      const at=data[29];
      if (at>=state[6]) return null;
      bytes.set(code.subarray(4*at,4*(at+PAGE)),4*TAIL);
      status=scan(ptr,size,2,0,0);
    }
    if (status===2) {
      new Uint32Array(buffer,ptr+4*HEADER,words.length).set(words);
      status=scan(ptr,size,3,records.length,0);
    }
    if (status===3) {
      const src=records[data[26]]?.bytes;
      if (!src || data[27]+data[28]>src.length) return null;
      bytes.set(src.subarray(data[27],data[27]+data[28]));
      status=scan(ptr,size,4,0,0);
    }
    state.set(data);
    return status<0 ? null : status;
  });
}

export async function findThresholdCoefficientsWasm({codeBytes,textLo,dataSections,program,signal=undefined}) {
  signal?.throwIfAborted();
  if (!(codeBytes instanceof Uint8Array) || !validVa(textLo) || (textLo&3n) ||
      !dataSections?.length || !program?.functionRange) return [];
  const code=bytesOf(codeBytes), words=Math.min(code.length,MAX_CODE_BYTES)>>>2;
  const state=new Uint32Array(HEADER), values=new BigUint64Array(state.buffer);
  values[0]=textLo;
  state[6]=words;
  const out=[];
  let metadata;
  for (let first=0;first<words-1;first+=BLOCK) {
    if (first) {
      await new Promise(resolve=>setTimeout(resolve,0)); // clock-ok: cooperative yield for cancellation
      signal?.throwIfAborted();
    }
    const start=Math.max(0,first-8);
    const hits=loops(code,start,first-start,Math.min(first+BLOCK,words-1)-start);
    for (const packed of hits) {
      const branch=start+(packed>>>4), loop=branch-(packed&15), site=textLo+BigInt(loop*4);
      const fn=program.functionRange(site);
      if (!validVa(fn?.start) || !validVa(fn?.end)) continue;
      values[1]=fn.start;
      values[2]=fn.end;
      state[7]=loop;
      state[8]=branch;
      metadata ??= sectionsOf(dataSections);
      const status=resolve(code,state,metadata);
      if (status===5) return out;
      if (status===4 || status===6) {
        out.push({addr:values[1],site,table:values[12],keyArg:state[22],keyBits:state[16]*8,
          rowCount:state[23],conversionSite:textLo+BigInt(4*state[21])});
        if (status===6) return out;
      }
    }
  }
  return out;
}
