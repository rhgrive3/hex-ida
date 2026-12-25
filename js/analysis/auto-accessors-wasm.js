// @ts-check
// Transport metadata, outliner bytes and field verifier proofs. Commands and
// record layouts are paired with analysis/auto_verify_accessors.hpp.
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { lookupForAutoGoal } from '../goals.js';
import { typeCode } from './auto-rank-lookup.js';
import { ensureAutoModel, wasmAutoFieldUse } from './auto-verify-wasm.js';

const TABLE=1, TAIL=2, RELOCATE=3, SUMMARY=4, SLOT=5, PICK=6, DEEP=7, SLOTS=9, SNAPSHOT=10;
const encodeVa = va => [Number(va & 0xffffffffn),Number(va >> 32n)];
function run(cmd, input, n=0, arg=0, output=input.length) {
  const words=Uint32Array.from(input);
  return requireAutoBatch('auto_accessor','hex_auto_accessor',words.byteLength,(scan,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,words.length);
    data.set(words);
    if (scan(ptr,words.byteLength,cmd,n,arg)) return null;
    return data.slice(0,output);
  });
}

export function autoMetadataTable(entries, helpers) {
  const keys=new Map(), n=entries.length;
  const words=new Uint32Array(1+3*n);
  for (let i=0;i<n;i++) {
    const [addr,value]=entries[i];
    if (!keys.has(addr)) keys.set(addr,keys.size);
    words[1+2*i]=keys.get(addr);
    words[2+2*i]=addr==null || value==null ? 0 : helpers ? value : 1;
  }
  const order=run(TABLE,words.subarray(0,1+2*n+keys.size),n,keys.size,1+n);
  const table=new Map();
  for (let i=0;i<order[0];i++) {
    const [key,value]=entries[order[1+i]];
    table.set(key,value);
  }
  return table;
}

// Preserve exact values for the public Map and return the verifier's
// compact ABI for automatic calls. Only out-of-width or oversized inputs
// use the native token-table operation, which accepts arbitrary BigInt keys.
export function autoPackedIvars(addresses, values, packed=true, helpers=false) {
  const n=addresses.length, bytes=4*(1+6*n);
  function tokenTable() {
    const entries=[];
    for(let i=0;i<n;++i) {
      const addr=addresses[i], value=values[i];
      entries.push([addr,typeof value==='number' && !helpers
        ? Number.isSafeInteger(value) ? BigInt(value) : null : value]);
    }
    return autoMetadataTable(entries,helpers);
  }
  if (bytes>8*1024*1024) return tokenTable();
  const input=new BigUint64Array(2*n), numbers=new Float64Array(input.buffer);
  const tags=new Uint32Array(n);
  for (let i=0;i<n;++i) {
    const addr=addresses[i], value=values[i];
    if (addr==null || value==null) continue;
    if (addr<0n || addr>0xffffffffffffffffn) return tokenTable();
    input[2*i]=addr;
    if (helpers) {
      tags[i]=3;
      input[2*i+1]=BigInt(value);
    } else if (typeof value==='number') {
      tags[i]=2;
      numbers[2*i+1]=value;
    } else {
      tags[i]=1;
      input[2*i+1]=value;
    }
  }
  const result=requireAutoBatch('auto_accessor','hex_auto_accessor',bytes,(scan,buffer,ptr)=>{
    const data=new BigUint64Array(buffer,ptr,2*n);
    data.set(input);
    new Uint32Array(buffer,ptr+16*n,n).set(tags);
    if (scan(ptr,bytes,SNAPSHOT,n,+!packed)) return null;
    const size=new Uint32Array(buffer,ptr+bytes-4,1)[0];
    return size<=n ? {size,packed:data.slice(0,2*size)} : null;
  });
  if(packed) return result;
  const table=new Map();
  for(let i=0;i<result.size;++i) {
    const index=Number(result.packed[2*i+1]);
    table.set(result.packed[2*i],helpers?values[index]:BigInt(values[index]));
  }
  return table;
}

export function autoTailTarget(pc, index, word) {
  const out=run(TAIL,[...encodeVa(pc),index,word]);
  return out[2] ? BigInt(out[0]) | BigInt(out[1])<<32n : null;
}

export function autoRelocateThunk(bytes, pc, index, maxBytes, thunk) {
  const data=run(RELOCATE,[...encodeVa(pc),...encodeVa(thunk.startVa),index,maxBytes,thunk.mask,...thunk.words],
    thunk.words.length);
  if (!data[0]) return bytes;
  const result=new Uint8Array(4*(index+data[0]));
  result.set(bytes.subarray(0,index*4));
  const view=new DataView(result.buffer);
  for (let i=0;i<data[0];i++) view.setUint32(4*(index+i),data[7+i],true);
  return result;
}

export function autoAccessorSummary(tasks, meta, results, slots) {
  const start=3+4*tasks.length;
  const input=new Uint32Array(start+slots.length);
  for (let i=0;i<tasks.length;i++) {
    const kind=meta[i].which;
    input.set([meta[i].candidateIndex,tasks[i].mode,kind==='getter'?1:kind==='setter'?2:0,
      +results[i].getter | +results[i].setter<<1],3+4*i);
  }
  const out=run(SUMMARY,input,tasks.length,slots.length);
  for (let i=0;i<tasks.length;i++) {
    const { candidateIndex,which }=meta[i];
    results[i].verified=!!out[3+4*i];
    if (which==='getter' || which==='setter') slots[candidateIndex][which]=results[i];
  }
  for (let i=0;i<slots.length;i++) slots[i].verified=!!out[start+i];
  return { verifiedCount:out[0],unverifiedCount:out[1],verified:!!out[2] };
}

function lookup(goal) {
  if (!goal) return null;
  return lookupForAutoGoal(goal) || autoWasmRequired('auto_accessor','lookupForAutoGoal');
}
const size = n => Number.isSafeInteger(n) && n>0 && n<=0xffffffff ? n : 0;
const storageCodes=['','storage-consistent','size-fits'];
function slotInput(slot, goal, opts) {
  const { getter:g, setter:s, candidate:c }=slot || {};
  const field=c?.field;
  const fit=lookup(goal)?.type(field?.type);
  return [+!!g?.verified | +!!g?.getter<<1 | +!!g?.exclusive<<2,
    +!!s?.verified | +!!s?.setter<<1 | +!!s?.fromArgument<<2,
    size(g?.measuredSize),size(field?.size),size(opts.pointerBytes),typeCode(field?.type)&15,
    +(opts.legacySizeFits===true),+(fit==='conflict'),...(Array.isArray(c?.evidence) ? c.evidence : []).map(e=>storageCodes.indexOf(e?.code))];
}
function readSlot(out,i=0) {
  return { getter:out[i]/100,setter:out[i+1]/100,storage:storageCodes[out[i+2]],index:out[i+3],
    pointerBytes:out[i+4],changed:!!out[i+5] };
}
export function autoSlotProof(slot,goal,opts) {
  return readSlot(run(SLOT,slotInput(slot,goal,opts),0,0,6));
}
export function autoSlotProofs(slots,goal,opts) {
  if (!slots.length) return [];
  const input=[];
  for (const slot of slots) {
    const row=slotInput(slot,goal,opts);
    if (input.length+1+row.length>2097152) autoWasmRequired('auto_accessor','slots');
    input.push(row.length);
    for (const value of row) input.push(value);
  }
  const out=run(SLOTS,input,slots.length,0,6*slots.length);
  return slots.map((_,i)=>readSlot(out,6*i));
}

export function autoPickMethods(methods, accessors, goal) {
  const names=lookup(goal);
  const addresses=new Map();
  function id(addr) {
    if (addr==null) return 0;
    const key=addr.toString();
    if (!addresses.has(key)) addresses.set(key,addresses.size+1);
    return addresses.get(key);
  }
  const input=[id(accessors?.getter?.addr),id(accessors?.setter?.addr),0,0];
  for (const m of methods) {
    const sel=String(m?.sel || '');
    input.push(id(m?.addr),+!!names?.name(sel),sel.length);
    for (let i=0;i<sel.length;i++) input.push(sel.charCodeAt(i));
  }
  const order=run(PICK,input,methods.length,0,4);
  return Array.from(order.subarray(1,1+order[0]),i=>methods[i]);
}

export function autoDeepProof(model, addr, offset) {
  const use=wasmAutoFieldUse(ensureAutoModel(model,addr),offset,true);
  const proof=run(DEEP,[use.sites.length,use.rmw.length,use.compares.length]);
  return { touches:proof[0]/100,rmw:proof[1]/100,guard:proof[2]/100,use };
}
