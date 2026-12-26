// @ts-check
// Automatic counterpart of the standalone xref linker. The suite injects
// scanConstRefs so both modes use the same chunked ARM64 scanner.
import { requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { address, autoIndices, orderedAddresses as ordered, siteResolver, sortObjects } from './auto-structure-wasm.js';

const WIDTH=16384;
const meta=Symbol.for('hex.normalizedFunctions');
const tags=[null,'vtable_member','vtable_ref','cxx_method','const_f32_ref','const_f64_ref','const_strided_id_ref'];
const nameOf=s=>typeof s==='string' && s ? s : null;
const vaOf=s=>address(s,true);
function command(cmd, words, n=0, flags=0, size=words.length) {
  return requireAutoBatch('auto_xref','hex_auto_xref',words.byteLength,(run,buffer,ptr)=>{
    const view=new Uint32Array(buffer,ptr,words.length);
    view.set(words);
    if (run(ptr,words.byteLength,cmd,n,flags)) return null;
    return view.slice(0,size);
  });
}

// Symbol metadata, user renames and optional provider callbacks are JS
// input sources. Preserve their precedence before joining by start VA.
function snapshot(source) {
  const rows=[];
  const program=typeof source?.functionRange==='function';
  const sym=program && !source.funcs && !source.functionList && !source.functions ? source.symbols : source;
  if (sym?.funcs instanceof BigUint64Array && sym.funcs.length && sym.addrs instanceof BigUint64Array &&
      Array.isArray(sym.names) && sym.renames instanceof Map && !Array.isArray(sym.functions) &&
      typeof sym.functions!=='function' && ordered(sym.funcs,true)) {
    const names=new Array(sym.funcs.length);
    if (sym.addrs.length===sym.names.length) {
      let addresses=sym.addrs, labels=sym.names;
      if (!ordered(addresses)) {
        const entries=[];
        for (let i=0;i<addresses.length;i++) if (nameOf(labels[i])) entries.push({va:addresses[i],name:labels[i]});
        const sorted=sortObjects(entries);
        addresses=BigUint64Array.from(sorted,row=>row.va);
        labels=sorted.map(row=>row.name);
      }
      let i=0,j=0;
      while (i<sym.funcs.length && j<addresses.length) {
        const n=Math.min(WIDTH,sym.funcs.length-i), m=Math.min(WIDTH,addresses.length-j);
        const words=new Uint32Array(2+3*n+2*m), values=new BigUint64Array(words.buffer,8,n+m);
        values.set(sym.funcs.subarray(i,i+n));
        values.set(addresses.subarray(j,j+m),n);
        const data=command(17,words,n,m), start=2+2*(n+m);
        if (!(data[0]+data[1]) || data[0]>n || data[1]>m) autoWasmRequired('auto_xref','hex_auto_xref');
        for (let k=0;k<data[0];k++) if (data[start+k]) names[i+k]=nameOf(labels[j+data[start+k]-1]);
        i+=data[0]; j+=data[1];
      }
    }
    const ends=sym.funcEnds?.length===sym.funcs.length ? sym.funcEnds : [];
    for (let i=0;i<sym.funcs.length;i++) {
      const va=sym.funcs[i];
      const end=typeof sym._functionEnd==='function' ? sym._functionEnd(i) : ends[i];
      rows.push({va,end:vaOf(end),name:(sym.renames.size ? nameOf(sym.renames.get(va.toString())) : null) ?? names[i] ?? null});
    }
    return rows;
  }
  function list(items) {
    if (!items?.[Symbol.iterator]) return;
    for (const t of items) {
      if (t==null) continue;
      const va=vaOf(typeof t==='object' ? t.start ?? t.va ?? t.addr ?? t.address : t);
      if (va!=null) rows.push({va,end:vaOf(t.end),size:vaOf(t.size),name:nameOf(t.name)});
    }
  }
  function provider(s) {
    if (!s) return;
    const funcs=s.funcs || [], ends=s.funcEnds?.length===funcs.length ? s.funcEnds : [];
    const items=typeof s.functionList==='function' ? s.functionList(null,Math.max(funcs.length,500000)) : s.functionList;
    if (Array.isArray(items)) list(items);
    for (let i=0;i<funcs.length;i++) {
      const va=vaOf(funcs[i]);
      if (va!=null) rows.push({va,end:vaOf(ends[i]),name:typeof s.nameAt==='function' ? nameOf(s.nameAt(va)) : null});
    }
    list(typeof s.functions==='function' ? s.functions() : s.functions);
  }
  if (Array.isArray(source) || source instanceof BigUint64Array) list(source);
  else {
    if (program) provider(source.symbols);
    provider(source);
  }
  return ordered(rows) ? rows : sortObjects(rows);
}

function ranges(items, hi, provider) {
  const output=[];
  let carry;
  for (let i=0;i<items.length;i+=WIDTH) {
    const group=items.slice(i,i+WIDTH);
    if (carry) group.unshift(carry);
    const n=group.length;
    const words=new Uint32Array(4+8*n), values=new BigUint64Array(words.buffer);
    values[0]=hi ?? 0n;
    for (let j=0;j<n;++j) {
      const row=group[j];
      values[2+4*j]=row.va;
      values[3+4*j]=row.end ?? 0n;
      values[4+4*j]=row.size ?? 0n;
      words[10+8*j]=row.name ? 1+j : 0;
    }
    const flags=+(i+WIDTH<items.length) | +!!provider<<1;
    const data=command(1,words,n,flags), out=new BigUint64Array(data.buffer);
    for (let j=0;j<data[3];j++) {
      const va=out[2+4*j], end=out[3+4*j], name=group[data[10+8*j]-1]?.name ?? null;
      if (j===data[2]) carry={va,end,name};
      else if (provider) {
        output.push({va,end,name});
        if (data[11+8*j]) {
          const r=provider.functionRange(va);
          if (r) output.push({va,end:vaOf(r.end),size:vaOf(r.size),name:nameOf(r.name)});
        }
      } else output.push({start:va,end,name});
    }
  }
  return output;
}

// REG-XREF-COLUMNS (tests/wasm-auto-links.test.mjs). Read the existing
// native extent column directly. Only the final function records need
// host objects, and neither the start nor symbol keys are copied back.
function functionColumns(sym, hi) {
  const index=sym?.[Symbol.for('hex.autoIndex')];
  if (!index?.extents || !sym[Symbol.for('hex.standardRanges')] ||
      typeof sym.functionRange==='function' || typeof sym.functions==='function' ||
      Array.isArray(sym.functions) || !(sym.funcs instanceof BigUint64Array) ||
      !(sym.addrs instanceof BigUint64Array) || !Array.isArray(sym.names) ||
      !(sym.renames instanceof Map) || sym.names.length!==sym.addrs.length) return null;
  const {funcs,addrs,names,renames}=sym;
  const n=funcs.length, m=addrs.length, words=2+5*n+2*m;
  if (!n || words>2097152 || !ordered(funcs,true) || !ordered(addrs)) return null;
  const {values}=index.extents(sym);
  const {ends,ids}=requireAutoBatch('auto_xref.columns','hex_auto_xref',words*4,(run,memory,ptr)=>{
    const data=new BigUint64Array(memory,ptr,1+2*n+m);
    data[0]=hi ?? 0n;
    data.set(funcs,1);
    for (let i=0;i<n;++i) data[1+n+i]=values[5*i+1];
    data.set(addrs,1+2*n);
    if (run(ptr,4*words,19,n,m)) return null;
    return {ends:data.slice(1+n,1+2*n),ids:new Uint32Array(memory,ptr+data.byteLength,n).slice()};
  });
  const out=new Array(n);
  for (let i=0;i<n;++i) {
    const start=funcs[i];
    const rename=renames.size ? nameOf(renames.get(start.toString())) : null;
    out[i]={start,end:ends[i],name:rename ?? (ids[i] ? nameOf(names[ids[i]-1]) : null)};
  }
  return out;
}

function normalize(src, textHi) {
  const hi=vaOf(textHi);
  src=typeof src?.functionRange==='function' ? autoIndices(src,src.symbols).program : autoIndices(null,src).symbols;
  let out=functionColumns(src,hi);
  if (!out) {
    let rows=snapshot(src);
    if (typeof src?.functionRange==='function') rows=ranges(rows,hi,src);
    out=ranges(rows,hi,null);
  }
  Object.defineProperty(out,meta,{value:{length:out.length,textHi:hi,safe53:false,auto:true}});
  return out;
}

function tables(input, base) {
  const list=Array.isArray(input) ? input : input?.tables || [];
  const raw=[];
  for (const item of list) {
    if (!item) continue;
    const span=vaOf(item.byteLen), off=vaOf(item.startOff);
    const va=item.va!=null ? vaOf(item.va) : base!=null && off!=null ? vaOf(base+off) : null;
    if (va!=null && span) raw.push({item,va,span});
  }
  if (!raw.length) return [];
  if (raw.length>65536) autoWasmRequired('auto_const_refs','hex_auto_const_refs');
  const words=new Uint32Array(raw.length*8), values=new BigUint64Array(words.buffer);
  for (let i=0;i<raw.length;i++) {
    values[i*4]=raw[i].va;
    values[i*4+1]=raw[i].span;
    words[i*8+6]=i;
  }
  const result=command(2,words,raw.length), out=new BigUint64Array(result.buffer);
  const sorted=[];
  for (let i=0;i<raw.length;i++) {
    const {item,va,span}=raw[result[i*8+6]];
    sorted.push({va,endVa:out[i*4+1],prefixMaxEnd:out[i*4+2],byteLen:Number(span),kind:Number(item.kind ?? 0),
      elementCount:item.elementCount ?? null, elemSize:item.elemSize ?? null, stride:item.stride ?? null});
  }
  const n=sorted.length, keyData=new Uint32Array(7*n+1);
  const addresses=new BigUint64Array(keyData.buffer,0,2*n), kinds=new Float64Array(keyData.buffer,0,2*n);
  for (let i=0;i<n;++i) {
    addresses[2*i]=sorted[i].va;
    kinds[2*i+1]=sorted[i].kind===0 ? 0 : sorted[i].kind;
  }
  const keys=command(16,keyData,n);
  for (let i=0;i<n;++i) sorted[i].key=keys[4*n+i];
  return sorted;
}

function ancestry(rtti) {
  const byName=new Map(),byVa=new Map();
  if (rtti.byRttiVa instanceof Map) for (const [raw,cls] of rtti.byRttiVa) {
    const key=vaOf(raw);
    if (key!=null && Array.isArray(cls?.baseClassNames)) byVa.set(key,cls.baseClassNames);
  }
  for (const cls of rtti.classes || []) {
    if (!Array.isArray(cls?.baseClassNames)) continue;
    const key=vaOf(cls.rttiVa), name=nameOf(cls.className);
    if (key!=null && !byVa.has(key)) byVa.set(key,cls.baseClassNames);
    if (name && !byName.has(name)) byName.set(name,cls.baseClassNames);
  }
  return {byName,byVa};
}

function link(opts, scan) {
  const {codeBytes:code,cxxRtti:rtti,vtables,arch='arm64'}=opts;
  const text=vaOf(opts.textVa), supplied=opts.functions;
  const funcs=supplied?.[meta]?.auto ? supplied : normalize(supplied,text!=null && code?.length ? text+BigInt(code.length) : null);
  const intervals=tables(opts.constTables,vaOf(opts.dataVa));
  const policy=new Uint32Array(8);
  new Float64Array(policy.buffer)[0]=typeof opts.maxInsns==='number'?opts.maxInsns:NaN;
  policy.set([code?.length || 0,+['arm64','aarch64','arm64e','arm64_32'].includes(String(arch).trim().toLowerCase()),
    +(code instanceof Uint8Array),+(text!=null),intervals.length,funcs.length],2);
  const summary=command(4,policy);
  const linked=new Map(), sites=[];
  const last=new Uint32Array(intervals.length);
  const stats={functionsInput:funcs.length,functionsLinked:0,vtableLinks:0,constTableLinks:0,
    scannedInsns:summary[0],truncated:!!summary[1]};
  const resolve=siteResolver(funcs,0n);
  let methodLinks=0;
  function flush() {
    const hits=[];
    const words=new Uint32Array(4+7*sites.length);
    words.set([stats.vtableLinks,methodLinks,stats.constTableLinks]);
    resolve(sites,(_addr,hit,_found,index)=>{
      const p=4+7*hits.length, sources=hit.bases;
      words[p]=index;
      words[p+1]=hit.table?.key ?? 0;
      words[p+2]=linked.get(index)?.tags ?? 0;
      words[p+4]=hit.type;
      words[p+5]=hit.table?.kind ?? 0;
      if (sources) words[p+6]=+!!sources[0] | +!!sources[1]<<1 | +!!sources[2]<<2;
      hits.push(hit);
    });
    sites.length=0;
    const n=hits.length;
    if (!n) return;
    // REG-XREF-COMPACT. The native index, scratch bitmap and rejected
    // duplicate rows never cross back to the host.
    const size=4*(5+11*n+last.length);
    const data=requireAutoBatch('auto_xref','hex_auto_xref',size,(run,memory,ptr)=>{
      const rows=new Uint32Array(memory,ptr,size/4);
      rows.set(words.subarray(0,4+7*n));
      rows.set(last,5+11*n);
      if (run(ptr,size,18,n,last.length) || rows[3]>n) return null;
      last.set(rows.subarray(5+11*n));
      return rows.slice(0,4+3*rows[3]);
    });
    stats.vtableLinks=data[0];
    methodLinks=data[1];
    stats.constTableLinks=data[2];
    for (let p=4;p<data.length;p+=3) {
      const i=data[p], hit=hits[i], index=words[4+7*i];
      if (!hit) autoWasmRequired('auto_xref','hex_auto_xref');
      let entry=linked.get(index);
      if (!entry) {
        entry={...funcs[index],vtableRefs:[],constTableRefs:[]};
        linked.set(index,entry);
      }
      entry.tags=data[p+1];
      if (hit.vtable) {
        const v=hit.vtable;
        entry.vtableRefs.push({vtableOff:v.vtableOff,vtableVa:v.va ?? null,entryCount:v.entryCount,
          hasRtti:!!v.hasRtti,encoding:v.encoding || 'absolute',section:v.section || null});
      } else if (hit.table) {
        const {va,byteLen,kind,elementCount,elemSize,stride}=hit.table;
        entry.constTableRefs.push({tableVa:va,byteLen,kind,elementCount,elemSize,stride,insnVa:hit.pc});
      } else {
        entry.cxxClass={...hit.info,baseClassNames:(hit.bases[data[p+2]] || []).slice()};
      }
    }
  }
  function queue(addr, hit) {
    const off=vaOf(addr);
    if (off==null) return;
    sites.push({off,hit});
    if (sites.length===WIDTH) flush();
  }
  if (funcs.length) {
    for (const v of Array.isArray(vtables) ? vtables : vtables?.vtables || []) {
      if (v) queue(v.firstFnVa,{type:0,vtable:v});
    }
    if (rtti) {
      const {byName,byVa}=ancestry(rtti);
      const slot=(addr,owner,rv,index,shared,names,ref,bases)=>{
        const primaryOwner=nameOf(owner);
        const info={primaryOwner,slotIndex:Number.isInteger(index)?index:null,isShared:!!shared,
          sharedOwners:Array.isArray(names)?names.slice():[]};
        queue(addr,{type:ref?2:1,info,bases:[Array.isArray(bases)?bases:null,byVa.get(vaOf(rv)),byName.get(primaryOwner)]});
      };
      const links=rtti.byFunction;
      if (typeof links?._forEachPrimaryDetailed==='function') links._forEachPrimaryDetailed(slot);
      else if (links) for (const [key,row] of links instanceof Map ? links : Object.entries(links)) {
        if (row) slot(row.fnVa ?? key,row.primaryOwner,row.primaryRttiVa,row.slotIndex,row.isShared,row.sharedOwners,
          row.isVtableRef,row.baseClassNames);
      }
    }
  }
  if (summary[3]) {
    scan(code,text,summary[0],intervals,(i,table)=>{
      const pc=text+4n*BigInt(i);
      queue(pc,{type:3,table,pc});
    });
  }
  if (sites.length) flush();
  const byFunction={};
  for (const entry of linked.values()) {
    let mask=entry.tags&0x1fffff;
    const names=[];
    while (mask) { names.unshift(tags[mask&7]); mask>>>=3; }
    entry.tags=names;
    byFunction['0x'+entry.start.toString(16)]=entry;
  }
  stats.functionsLinked=linked.size;
  if (rtti!=null) stats.cxxMethodLinks=methodLinks;
  return {byFunction,stats,skippedCodeScan:!!summary[2]};
}
export const autoXref=Object.freeze({normalize,link});
