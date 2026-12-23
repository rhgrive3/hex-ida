// @ts-check
// Transport metadata, outliner bytes and field verifier proofs. Commands and
// record layouts are paired with analysis/auto_verify_accessors.hpp.
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { lookupForAutoGoal } from '../goals.js';
import { typeCode } from './auto-rank-lookup.js';
import { ensureAutoModel, wasmAutoFieldUse } from './auto-verify-wasm.js';

const TABLE=1, TAIL=2, RELOCATE=3, SUMMARY=4, SLOT=5, PICK=6, DEEP=7;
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
    words[2+2*i]=helpers ? value : 1;
  }
  const order=run(TABLE,words.subarray(0,1+2*n+keys.size),n,keys.size,1+n);
  const table=new Map();
  for (let i=0;i<order[0];i++) {
    const [key,value]=entries[order[1+i]];
    table.set(key,value);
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
export function autoSlotProof(slot, goal, opts) {
  const { getter:g, setter:s, candidate:c }=slot;
  const field=c.field;
  const fit=lookup(goal)?.type(field?.type);
  const input=[+!!g?.verified | +!!g?.getter<<1 | +!!g?.exclusive<<2,
    +!!s?.verified | +!!s?.setter<<1 | +!!s?.fromArgument<<2,
    size(g?.measuredSize),size(field?.size),size(opts.pointerBytes),typeCode(field?.type)&15,
    +(opts.legacySizeFits===true),+(fit==='conflict'),...c.evidence.map(e=>storageCodes.indexOf(e?.code))];
  const out=run(SLOT,input,0,0,6);
  return { getter:out[0]/100,setter:out[1]/100,storage:storageCodes[out[2]],index:out[3],
    pointerBytes:out[4],changed:!!out[5] };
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
