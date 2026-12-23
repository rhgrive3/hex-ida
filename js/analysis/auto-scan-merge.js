// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

export const VTABLE=6, CONSTANT=7, JUMP=8, RMW=9;

function execute(words,mode,n,width=0) {
  return requireAutoBatch('auto_scan_merge','hex_auto_xref',words.byteLength,(run,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,words.length);
    data.set(words);
    if (run(ptr,words.byteLength,mode,n,width)) return null;
    return data.slice(0,mode===10?5:1+6*data[0]);
  });
}

export function autoMerge(rows,mode,width=0) {
  if (!rows.length) return [];
  const input=new Uint32Array(1+6*rows.length);
  for (let i=0;i<rows.length;i++) {
    const r=rows[i], p=1+6*i;
    input[p]=r.vtableOff ?? r.startOff ?? r.brOff ?? r.loadOff;
    input[p+1]=r.entryCount;
    if (mode===CONSTANT) input[p+1]=r.byteLen;
    if (mode===RMW) input[p+1]=r.storeOff;
    input[p+2]=r.flags ?? r.kind;
    input[p+3]=r.stride;
    input[p+4]=r.elemSize;
    input[p+5]=i;
  }
  const out=execute(input,mode,rows.length,width), result=[];
  for (let i=0;i<out[0];i++) {
    const p=1+6*i, r=rows[out[p+5]];
    if (mode===VTABLE) {
      r.entryCount=out[p+1];
      r.flags=out[p+2];
      r.pacStripped=!!(r.flags&2);
    } else if (mode===CONSTANT) {
      r.byteLen=out[p+1];
      r.elementCount=out[p+4];
    }
    result.push(r);
  }
  return result;
}

export function autoRoleCounts(roles) {
  const words=new Uint32Array(5+Math.ceil(roles.length/4));
  new Uint8Array(words.buffer,20).set(roles);
  const [,leafCount,dispatcherCount,utilityHubCount,recursiveCount]=execute(words,10,roles.length);
  return {recursiveCount,dispatcherCount,utilityHubCount,leafCount};
}
