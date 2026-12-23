// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';

export const VTABLE=6, CONSTANT=7, JUMP=8, RMW=9;

function execute(words,mode,n,width=0) {
  return requireAutoBatch('auto_scan_merge','hex_auto_xref',words.byteLength,(run,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,words.length);
    data.set(words);
    if (run(ptr,words.byteLength,mode,n,width)) return null;
    if (mode>=12) {
      words.set(data);
      return words;
    }
    return data.slice(0,mode===10?5:1+6*data[0]);
  });
}

// The host owns the input and work arrays. Each scratch lease transfers
// at most two 16K-record input pages and their merged output. All order,
// duplicate and interval decisions stay inside hex_auto_xref.
const PAGE=16384, ROW=6;
function orderedHits(data,mode) {
  const count=data.length/ROW;
  for (let i=0;i<count;i+=PAGE) {
    const part=data.subarray(ROW*i,ROW*(i+PAGE));
    execute(part,12,part.length/ROW,mode);
  }
  if (count<=PAGE) return data;
  let dest=new Uint32Array(data.length);
  for (let span=PAGE;span<count;span*=2) {
    for (let start=0;start<count;start+=2*span) {
      const mid=Math.min(start+span,count), end=Math.min(start+2*span,count);
      let i=start, j=mid;
      while (i<mid && j<end) {
        const left=Math.min(mid-i,PAGE), right=Math.min(end-j,PAGE);
        const n=left+right;
        const page=new Uint32Array(2+2*ROW*n);
        page[0]=left;
        page.set(data.subarray(ROW*i,ROW*(i+left)),2);
        page.set(data.subarray(ROW*j,ROW*(j+right)),2+ROW*left);
        execute(page,13,n,mode);
        const used=page[0]+page[1];
        dest.set(page.subarray(2+ROW*n,2+ROW*(n+used)),ROW*(i+j-mid));
        i+=page[0];
        j+=page[1];
      }
      dest.set(data.subarray(ROW*i,ROW*mid),ROW*(i+j-mid));
      dest.set(data.subarray(ROW*j,ROW*end),ROW*j);
    }
    [data,dest]=[dest,data];
  }
  return data;
}

function mergePages(data,mode,width) {
  const ordered=orderedHits(data,mode);
  // Header [complete, width, carry count, final / output order, end lo, end hi].
  // Command 14 returns the incomplete row immediately after the completed rows.
  const state=new Uint32Array(6+ROW);
  state[1]=width;
  let used=0;
  for (let start=0;start<ordered.length;start+=ROW*PAGE) {
    const block=ordered.subarray(start,start+ROW*PAGE);
    const n=state[2]+block.length/ROW;
    const page=new Uint32Array(6+ROW*n);
    page.set(state);
    page[3]=Number(start+block.length===ordered.length);
    page.set(block,6+ROW*state[2]);
    execute(page,14,n,mode);
    const written=ROW*page[0];
    ordered.set(page.subarray(6,6+written),used);
    used+=written;
    state.set(page.subarray(0,6));
    if (state[2]) state.set(page.subarray(6+written,6+written+ROW),6);
  }
  const compact=ordered.subarray(0,used);
  return state[3] ? orderedHits(compact,state[3]) : compact;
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
  const out=rows.length<=PAGE ? execute(input,mode,rows.length,width).subarray(1)
    : mergePages(input.subarray(1),mode,width);
  const result=[];
  for (let p=0;p<out.length;p+=ROW) {
    const r=rows[out[p+5]];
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
