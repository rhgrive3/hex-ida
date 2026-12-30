// @ts-check
import { getEngineMode, recordWasmCall } from '../../core/hex-engine-bridge.js';
import { sortedWords, sortedWordGroups } from '../auto-structure-wasm.js';
import { requireAutoBatch, autoWasmRequired } from '../../core/wasm-auto-batch.js';

// mode 0 selects the most-derived constructor class, modes 1 and 2 resolve
// slot owners in compact and general tables respectively. Never split a
// group of references to one function across two native decisions.
export function nativeOwners(bases, mode, emit) {
  const n = bases.length, offsets = new Uint32Array(n+1), parents = [];
  for (let i=0;i<n;++i) {
    for (const id of bases[i] || []) parents.push(id);
    offsets[i+1]=parents.length;
  }
  const data = new Uint32Array(400000);
  const keys = [];
  let used = 0;
  function flush() {
    if (!used) return;
    const size = 4*(7*n+1+parents.length+used);
    requireAutoBatch('auto_rtti_owners','hex_auto_rtti_owners',size,(run,buffer,ptr) => {
      const view = new Uint32Array(buffer,ptr,size/4);
      const skip = offsets.length+parents.length;
      view.set(offsets);
      view.set(parents,offsets.length);
      view.set(data.subarray(0,used),skip);
      if (run(ptr,size,n,parents.length,used,mode)) return null;
      data.set(view.subarray(skip,skip+used));
      return true;
    });
    for (const {key,start} of keys) {
      const id = data[start];
      const shared = id===0xffffffff ? data.subarray(start+3,start+3+data[start+2]) : null;
      emit(key,id|0,data[start+1],shared);
    }
    keys.length=0;
    used=0;
  }
  function add(key, count, write) {
    if (used+3+count*3>data.length) flush();
    if (3+count*3>data.length) autoWasmRequired('auto_rtti_owners','group_limit');
    keys.push({key,start:used});
    data[used]=count;
    used+=3;
    write((id,slot,offset) => {
      data[used++]=id;
      data[used++]=slot;
      data[used++]=+(offset!==0);
    });
  }
  return {add,flush};
}

// REG-VTABLE-PACKED. Keep callback reads outside scratch. Pass raw
// address pairs and one byte of flags per function. Even a known
// function may terminate its predecessor, so filtering stays native.
function referenceInputs(source,opts,parse) {
  const cap=1<<22;
  let n=0, input=new Float64Array(2*Math.min(cap,source.length || 0));
  let flags=new Uint8Array(input.length/2);
  const rows=typeof source[Symbol.iterator]==='function' ? source : Array.from(source);
  for (const f of rows) {
    if (n===cap) autoWasmRequired('auto_vtable_ranges','range_limit');
    if (2*n===input.length) {
      const count=Math.min(cap,Math.max(16,n*2));
      const next=new Float64Array(2*count), bits=new Uint8Array(count);
      next.set(input); bits.set(flags); input=next; flags=bits;
    }
    const known=opts.cxxRtti.byFunction;
    const start=typeof f==='bigint' ? f : parse(f?.start ?? f?.va ?? f?.addr ?? f?.address);
    const end=parse(f?.end), size=parse(f?.size);
    input[2*n]=Number(start ?? NaN);
    input[2*n+1]=Number(end ?? size ?? 0);
    flags[n]=+!!known?.has(start) | (end==null ? 2 : 0);
    ++n;
  }
  return {input,flags,n};
}

// REG-VTABLE-PAGES (tests/wasm-rtti-xref-pipeline.test.mjs): an app with more
// than 262,144 functions lost its whole overview to AUTO_WASM_REQUIRED. Scan
// sorted functions in pages. The row after a page is passed as a known
// function, so it still ends its predecessor but is not scanned twice.
const RANGE_PAGE=262144;
function rangePages(input,n) {
  if (n<=RANGE_PAGE) return [[0,n,n]];
  for (let i=1;i<n;++i) if (!(input[2*i]>=input[2*i-2])) autoWasmRequired('auto_vtable_ranges','range_limit');
  const pages=[];
  for (let from=0;from<n;) {
    let to=Math.min(n,from+RANGE_PAGE-1);
    while (to<n && to>from && input[2*to]===input[2*to-2]) --to;
    if (to===from) autoWasmRequired('auto_vtable_ranges','range_limit');
    pages.push([from,to,Math.min(n,to+1)]);
    from=to;
  }
  return pages;
}

export function automaticReferences(opts,classes,tableMap,codeBytes,textVa,parse) {
  const {n:rows,input,flags}=referenceInputs(opts.functions || [],opts,parse);
  if (tableMap.size>262144) autoWasmRequired('auto_vtable_ranges','range_limit');
  const addresses=BigUint64Array.from(tableMap.keys(),BigInt);
  const tableClasses=Array.from(tableMap.values(),group=>Array.isArray(group) ? Array.from(group) : group);
  const names = new Map(Array.from(classes,(c,i) => [c?.className,i]));
  const parents = Array.from(classes,c => (c?.baseClassNames || []).map(name => names.get(name)).filter(i => i!=null));
  const addedByFunction = new Map();
  let resolvedUnique=0, resolvedShared=0;
  const owners = nativeOwners(parents,0,(fnVa,id,slot,shared) => {
    const cls = classes[id];
    if (shared) ++resolvedShared;
    else ++resolvedUnique;
    addedByFunction.set(fnVa,{fnVa,primaryOwner:cls?.className ?? null,primaryRttiVa:cls?.rttiVa ?? null,
      slotIndex:null,isShared:!!shared,sharedOwners:shared?sortedWords(Array.from(shared,i=>classes[i].className)):[],isVtableRef:true});
  });
  const v=addresses.length, limit=256*1024;
  const code=new Uint8Array(codeBytes.buffer,codeBytes.byteOffset,codeBytes.length);
  const byFunction=new Map();
  let pages=0;
  // REG-VTABLE-RESIDENT. Only native byte requests cross the boundary.
  // A provider or an owner callback must never run during this lease.
  const scan=(from,to,last)=>{
  const n=last-from, bytes=Math.max(32*n,8*(n+36)+12*v+3*limit);
  return requireAutoBatch('auto_vtable_ranges','hex_auto_vtable_refs',bytes,(run,buffer,ptr)=>{
    new Float64Array(buffer,ptr,2*n).set(input.subarray(2*from,2*last));
    const known=new Uint8Array(buffer,ptr+16*n,n);
    known.set(flags.subarray(from,last));
    if (last>to) known[n-1]|=1;
    if (run(ptr,bytes,textVa,n,v,0x80000000,code.length)!==0) return null;
    const page=new Uint32Array(buffer,ptr+8*n,5);
    new BigUint64Array(buffer,ptr+8*(n+36),v).set(addresses);
    const base=ptr+8*(n+36)+12*v;
    const data=new Uint8Array(buffer,base,limit);
    const pairs=new Uint32Array(buffer,base+limit,limit/2);
    while (page[4]) {
      data.set(code.subarray(page[3],page[4]));
      const used=run(ptr,bytes,textVa,n,v,0x80000001,code.length);
      if (used<0 || used>limit/4) return null;
      // Consume the page in place. The private class-ID snapshot has
      // no provider callbacks and no view survives the next native call.
      ++pages;
      for (let i=0;i<2*used;i+=2) {
        if (pairs[i+1]>=v) return null;
        const fn=textVa+BigInt(pairs[i]), group=tableClasses[pairs[i+1]];
        let ids=byFunction.get(fn);
        if (!ids) byFunction.set(fn,ids=[]);
        if (Array.isArray(group)) for (let j=0;j<group.length;++j) ids.push(group[j]);
        else ids.push(group);
      }
    }
    return page[0];
  });
  };
  let scannedFunctions=0;
  if (rows) for (const [from,to,last] of rangePages(input,rows)) scannedFunctions+=scan(from,to,last);
  for (let i=0;i<pages;++i) recordWasmCall('auto_vtable_refs');
  for (const [fn,ids] of byFunction) owners.add(fn,ids.length,put => {
    for (const id of ids) put(id,0,0);
  });
  owners.flush();
  return {addedByFunction,stats:{scannedFunctions,resolvedUnique,resolvedShared,elapsedMs:0}};
}

const maxAddress=0xffffffffffffffffn;
function address64(value) {
  if (value==null) return 0n;
  // REG-RTTI-SLOT-PLAN: a marker at 2**64 + table + 16 must
  // never wrap into the table (stripped-rtti-resolver.test.mjs).
  if (value<0n || value>maxAddress) autoWasmRequired('auto_rtti_slot_plan','address');
  return value;
}

export function orderSections(entries) {
  const n=entries.length;
  if (!n) return;
  const addresses=new BigUint64Array(n);
  for (let i=0;i<n;++i) addresses[i]=address64(entries[i].va);
  const ids=requireAutoBatch('auto_rtti_sections','hex_auto_vtable_ranges',32*n,(run,buffer,ptr)=>{
    const data=new BigUint64Array(buffer,ptr,3*n);
    for(let i=0;i<n;++i) data[3*i]=addresses[i];
    if(run(ptr,32*n,n,0,0,3)!==0x40000000+n) return null;
    return new Uint32Array(buffer,ptr+24*n,n).slice();
  });
  const source=entries.slice();
  for(let i=0;i<n;++i) entries[i]=source[ids[i]];
}

function sectionRanges(entries) {
  const regions=new BigUint64Array(entries.length*2);
  entries.forEach((s,i)=>{regions[i*2]=address64(s.va);regions[i*2+1]=address64(s.vaEnd);});
  return regions;
}

// Each marker is visible to every query, including queries on an earlier
// page. The engine orders and deduplicates the markers and returns the
// nearest aligned boundary, section handles and slot policy for each row.
export function planSlots(entries,tables,resolveVa,parse,countOf,width,format,max,fast,safe,known) {
  const n=tables.length, regions=sectionRanges(entries);
  const markers=new BigUint64Array(2*n), rows=new Array(n);
  if(max>0xffffffff) autoWasmRequired('auto_rtti_slot_plan','max_slots');
  for(let i=0;i<n;++i) {
    const v=tables[i];
    if(!v || typeof v!=='object') continue;
    const type=parse(v.rttiVa);
    markers[2*i+1]=address64(type);
    if(type) known.add(type);
    if(!v.hasRtti) continue;
    const table=resolveVa(v);
    markers[2*i]=address64(table);
    if(!type) continue;
    const encoding=v.encoding || (format===6?'chained_offset':'absolute');
    rows[i]={type,table,encoding,count:countOf(v.entryCount) ?? 0,exact:v.exactEntryCount===true};
  }
  for(let start=0;start<n;start+=65536) {
    const count=Math.min(65536,n-start);
    const result=new Uint32Array(5*count);
    result.fill(max,0,count);
    for(let offset=0;offset<n;offset+=196608) {
      const m=Math.min(196608,n-offset);
      const bytes=regions.byteLength+16*m+52*count;
      requireAutoBatch('auto_rtti_slot_plan','hex_auto_rtti_slots',bytes,(run,buffer,ptr)=>{
        const data=new BigUint64Array(buffer,ptr,regions.length+2*m+4*count);
        data.set(regions);
        data.set(markers.subarray(2*offset,2*(offset+m)),regions.length);
        const base=ptr+regions.byteLength+16*m;
        const nums=new Float64Array(buffer,base,4*count);
        const flags=new Uint32Array(buffer,base,8*count);
        for(let i=0;i<count;++i) {
          const row=rows[start+i], encoding=row?.encoding;
          const p=regions.length+2*m+4*i;
          data[p]=markers[2*(start+i)];
          data[p+1]=markers[2*(start+i)+1];
          nums[4*i+2]=row?.count ?? 0;
          flags[8*i+6]=encoding==='relative32'?2:encoding==='chained_offset'?1:0;
        }
        const out=new Uint32Array(buffer,base+32*count,5*count);
        out.set(result.subarray(0,count));
        if(run(ptr,bytes,count,max,width,4,regions.length/2,+fast,safe,0n,0n,0n,m)!==0x40000000+count) return null;
        result.set(out);
        return true;
      });
    }
    for(let i=0;i<count;++i) {
      const row=rows[start+i];
      if(!row) continue;
      // A table the loader measured ends there: what follows may be a typeinfo
      // bound to the runtime, whose words look like more slots.
      row.limit=row.exact ? Math.min(result[i],row.count) : result[i];
      row.section=entries[result[count+i]-1];
      row.typeSection=result[2*count+i];
      row.minimum=result[3*count+i];
      row.stride=result[4*count+i]&15;
      row.truncated=!!(result[4*count+i]&16);
      row.fast=!!(result[4*count+i]&32);
    }
  }
  return rows;
}

export function slotReader(entries,headers,types,numericHeaders,numericTypes,image,lo,hi,format,pac,max) {
  const sections = sectionRanges(entries);
  return (section,offset,end,table,min,stride,encoding,fast,limit=null) => {
    const n = Math.min(limit ?? max,Math.floor((end-offset)/stride));
    const kind = fast ? 3 : encoding==='relative32' ? 2 : encoding==='chained_offset' ? 1 : 0;
    const fmt = !kind && format===6 ? 0 : format || 0;
    const ranges = fast ? null : sections;
    const skip = ranges?.byteLength || 0;
    const size = skip+n*((limit==null?17:16)+stride);
    if (!n) return new Uint32Array(0);
    const bytes = new Uint8Array(section.dv.buffer,section.dv.byteOffset+offset,n*stride);
    const boundary = limit==null ? new Uint8Array(n) : null;
    // REG-RTTI-FIRST-BOUNDARY (tests/wasm-rtti-xref-pipeline.test.mjs):
    // with headers at slots 0, 2 and 5 and minimum 1, only slot 2 can
    // stop this table. The native reader never consumes later markers.
    // Keep n and the original lease size for validation by the engine.
    if (boundary && fast) {
      const addr = Number(table);
      for (let j=min;j<n;++j) {
        const va = addr+stride*j;
        if (numericHeaders.has(va) || numericTypes.has(va)) {
          boundary[j]=1;
          break;
        }
      }
    } else if (boundary) {
      for (let j=min;j<n;++j) {
        const va = table+BigInt(stride*j);
        if (headers.has(va) || types.has(va) || numericHeaders?.has(Number(va)) || numericTypes?.has(Number(va))) {
          boundary[j]=1;
          break;
        }
      }
    }
    return requireAutoBatch('auto_rtti_slots','hex_auto_rtti_slots',size,(run,buffer,ptr) => {
      if (ranges) new BigUint64Array(buffer,ptr,ranges.length).set(ranges);
      const view = new Uint8Array(buffer,ptr+skip+n*16,size-skip-n*16);
      view.set(bytes);
      if(boundary) view.set(boundary,bytes.length);
      const count = run(ptr,size,n,min,stride,boundary?kind:kind|8,fmt,+pac,table,image,lo,hi,skip/16);
      if (count<0 || count>n) return null;
      return new Uint32Array(buffer,ptr+skip,count*4).slice();
    });
  };
}

// Caller callbacks (including resolveBindSymbol) may overwrite an earlier
// table. Snapshot that table before visiting the next type. Copy the
// result columns directly to private slot buffers while scratch is live.
export function packedSlotWriter(state,image,lo,hi,ensure) {
  const rows=new Uint32Array(2*1024), requests=[];
  const {SlotArray}=state, width=SlotArray.BYTES_PER_ELEMENT;
  const input=new Uint8Array(8*(width===2?131072:250000));
  let first=0, used=0;
  function flush() {
    const n=requests.length;
    if (!n) return;
    const start=state.slotCount;
    ensure(start+used);
    const size=8*n+(12+2*width)*used;
    const count=requireAutoBatch('auto_rtti_slots','hex_auto_rtti_slots',size,(run,buffer,ptr)=>{
      const ranges=new Uint32Array(buffer,ptr,2*n);
      ranges.set(rows.subarray(0,2*n));
      new Uint8Array(buffer,ptr+8*n,8*used).set(input.subarray(0,8*used));
      const count=run(ptr,size,n,used,8,width===2?6:7,0,0,BigInt(first),image,lo,hi,0)-0x40000000;
      if(count<0 || count>used || ranges[2*n-2]!==count) return null;
      rows.set(ranges);
      const base=ptr+8*(n+used);
      state.slotFnOff.set(new Int32Array(buffer,base,count),start);
      state.slotVtIdArr.set(new SlotArray(buffer,base+4*used,count),start);
      state.slotIdxArr.set(new SlotArray(buffer,base+(4+width)*used,count),start);
      return count;
    });
    for(let i=0,prev=0;i<n;++i) {
      const cls=requests[i],end=rows[2*i];
      if(end===prev) continue;
      if(!cls._slotRanges) cls._slotRanges=[];
      cls._slotRanges.push(start+prev,start+end);
      cls.methodCount+=end-prev;
      prev=end;
    }
    state.slotCount+=count;
    requests.length=0;
    used=0;
  }
  function add(cls,id,section,offset,end,planned) {
    const n=Math.min(planned.limit,Math.floor((end-offset)/8));
    // REG-RTTI-COLUMNS: preserve the scalar decoder's 250000 slot
    // bound for a single wide table (stripped-rtti-resolver.test.mjs).
    if(n>250000) autoWasmRequired('auto_rtti_slots','table_limit');
    if(requests.length===rows.length/2 || (used+n)*8>input.length) flush();
    if(!requests.length) first=id;
    rows[2*requests.length]=n;
    rows[2*requests.length+1]=planned.minimum;
    input.set(new Uint8Array(section.dv.buffer,section.dv.byteOffset+offset,n*8),used*8);
    requests.push(cls);
    used+=n;
  }
  return {add,flush};
}

export function indexSlots(state) {
  let start = 0;
  while (start<state.slotCount) {
    if (state.htCount>=state.htLimit) state.rehash();
    const slots = state.htKey.length;
    const n = Math.min(state.slotCount-start, 524288);
    const size = 8*slots+4*(n+1);
    state.htCount = requireAutoBatch('auto_rtti_index','hex_auto_rtti_index',size,(run,buffer,ptr) => {
      const words = new Int32Array(buffer,ptr,size/4);
      words.set(state.htKey);
      words.set(state.htHead,slots);
      words.set(state.slotFnOff.subarray(start,start+n),slots*2);
      const count = run(ptr,size,n,slots,start,state.htCount|0x80000000)-0x40000000;
      const consumed = words[slots*2+n];
      if (count<0 || count>state.htLimit || consumed<=0 || consumed>n) return null;
      state.htKey.set(words.subarray(0,slots));
      state.htHead.set(words.subarray(slots,slots*2));
      state.slotNext.set(words.subarray(slots*2,slots*2+consumed),start);
      start+=consumed;
      return count;
    });
  }
}
// The packed representation fits a single lease for ordinary images. Keep
// chunked native groups for larger indexes. Neither path runs
// ownership selection in JS.
function packedOwners(state,types,vtIds,vtOffsets,primary,slot,shared) {
  const n=types.length, tables=vtIds.length, size=state.htKey.length, slots=state.slotCount;
  const wide=Number(state.SlotArray===Uint32Array);
  const words=3+2*(tables+size)+(3+wide)*slots;
  if(words>2000000) return false;
  const offsets=new Uint32Array(n+1), parents=[];
  for(let i=0;i<n;++i) {
    for(const id of types[i].baseIds) parents.push(id);
    offsets[i+1]=parents.length;
  }
  const bytes=4*(7*n+1+parents.length+words);
  if(bytes>8388608) return false;
  const ids=requireAutoBatch('auto_rtti_owners','hex_auto_rtti_owners',bytes,(run,buffer,ptr)=>{
    const data=new Int32Array(buffer,ptr,bytes/4);
    data.set(offsets);
    data.set(parents,n+1);
    const at=n+1+parents.length;
    data.set([size,tables,slots],at);
    data.set(vtIds,at+3);
    data.set(vtOffsets,at+3+tables);
    const keys=at+3+2*tables;
    data.set(state.htKey,keys);
    data.set(state.htHead,keys+size);
    const links=keys+2*size;
    data.set(state.slotNext.subarray(0,slots),links);
    const meta=new state.SlotArray(buffer,ptr+4*(links+slots),2*slots);
    meta.set(state.slotVtIdArr.subarray(0,slots));
    meta.set(state.slotIdxArr.subarray(0,slots),slots);
    const used=run(ptr,bytes,n,parents.length,words,4+wide)-0x40000000;
    if(used<0 || used>slots) return null;
    primary.set(data.subarray(keys,keys+size));
    slot.set(data.subarray(keys+size,keys+2*size));
    const first=links+(2+wide)*slots;
    return data.slice(first,first+used);
  });
  const hashes=[], groups=[];
  let start=0;
  for(let h=0;start<ids.length && h<size;++h) {
    if(primary[h]>=0) continue;
    const end=start-primary[h];
    primary[h]=-1;
    hashes.push(h);
    groups.push(Array.from(ids.subarray(start,end),i=>types[i].className));
    start=end;
  }
  const names=sortedWordGroups(groups,true);
  for(let i=0;i<hashes.length;++i) shared.set(hashes[i],names[i]);
  return true;
}

export function compactOwners(state,types,vtIds,vtOffsets,primary,slot,shared) {
  if(packedOwners(state,types,vtIds,vtOffsets,primary,slot,shared)) return shared.size;
  const owners = nativeOwners(types.map(t => t.baseIds),1,(h,id,index,ids) => {
    primary[h]=id;
    slot[h]=index;
    if (ids) shared.set(h,sortedWords(Array.from(ids,i=>types[i].className), true));
  });
  const {slotNext,slotVtIdArr,slotIdxArr,htHead,htKey} = state;
  for (let h=0;h<htKey.length;++h) {
    if (!htKey[h]) continue;
    let count=0;
    for (let p=htHead[h];p>=0;p=slotNext[p]) ++count;
    owners.add(h,count,put => {
      for (let p=htHead[h];p>=0;p=slotNext[p]) {
        const vt = slotVtIdArr[p];
        put(vtIds[vt],slotIdxArr[p],vtOffsets[vt]);
      }
    });
  }
  owners.flush();
  return shared.size;
}

export function generalOwners(groups,types,byFunction,empty) {
  let sharedCount = 0;
  const owners = nativeOwners(types.map(t => t.baseIds),2,(fnVa,id,slotIndex,ids) => {
    const primary = types[id];
    if (ids) ++sharedCount;
    byFunction.set(fnVa,{
      fnVa,primaryOwner:primary?.className ?? null,primaryRttiVa:primary?.rttiVa ?? null,
      slotIndex,isShared:!!ids,sharedOwners:ids?sortedWords(Array.from(ids,i=>types[i].className), true):empty,
      allOwners:groups.get(fnVa),
    });
  });
  for (const [key,rows] of groups) owners.add(key,rows.length,put => {
    for (const row of rows) put(row._tiId,row.slotIndex,row.offsetToTop);
  });
  owners.flush();
  return sharedCount;
}

const decoder = new TextDecoder(), encoder = new TextEncoder();
function snapshot(section,address,limit,page=null,index=0) {
  if(!section) return null;
  const offset=Number(address-section.va);
  const live=new Uint8Array(section.dv.buffer,section.dv.byteOffset+section.fileOffset+offset,
    Math.min(limit,section.fileSize-offset));
  if(!page) return {live,input:live.slice()};
  const input=page.subarray(index*limit,index*limit+live.length);
  input.set(live);
  return {live,input};
}

// REG-RTTI-BATCH (tests/stripped-rtti-resolver.test.mjs). A preceding
// bind callback can change both a descriptor and the spelling behind an
// unchanged pointer. Check each speculative snapshot on first use only.
// Once visited, the ordinary depth-first caches retain their old semantics.
function current(row) {
  const {live,input}=row;
  if(live.length!==input.length) return false;
  for(let i=0;i<input.length;++i) if(live[i]!==input[i]) return false;
  return true;
}

function decodeNames(rows) {
  const n=rows.length;
  if(!n) return;
  const bytes=17000*n;
  requireAutoBatch('auto_rtti_name','hex_auto_rtti_name',bytes,(run,buffer,ptr)=>{
    for(let i=0;i<n;++i) {
      const {input}=rows[i], base=ptr+17000*i;
      new Uint8Array(buffer,base+2,input.length).set(input);
      new Uint32Array(buffer,base+16992,1)[0]=input.length;
    }
    if(run(ptr,bytes,0x40000000+n)!==0x40000000+n) return null;
    for(let i=0;i<n;++i) {
      const base=ptr+17000*i;
      const count=new Uint32Array(buffer,base+16996,1)[0];
      if(count>33) return null;
      if(!count) continue;
      const parts=new Uint32Array(buffer,base+16704,66);
      if(parts[1]>16384 || parts[0]>rows[i].input.length) return null;
      const text=new Uint8Array(buffer,base+304,parts[1]);
      const className=decoder.decode(text), paths=[];
      for(let j=1;j<count;++j) {
        const start=parts[2*j];
        paths.push(decoder.decode(text.subarray(start,start+parts[2*j+1])));
      }
      rows[i].info={mangledName:decoder.decode(rows[i].input.subarray(0,parts[0])),className,
        shortClassName:paths.pop() || className,namespacePath:paths};
    }
    return true;
  });
}

// One spelling for a manual tool. Null when the engine is not loaded, so that
// tool keeps its own reader (REG-RTTI-CLOSURE-NAME).
export function closureName(mangled) {
  const input=new Uint8Array(257);
  if(mangled.length>256) return null;
  encoder.encodeInto(mangled,input);
  const row={input,info:null};
  try { decodeNames([row]); } catch (error) {
    if(error?.code!=='AUTO_WASM_REQUIRED') throw error;
    return null;
  }
  return row.info && {className:row.info.className,shortClassName:row.info.shortClassName,
    namespacePath:row.info.namespacePath};
}

function decodeTypes(rows,regions,context) {
  const {image,lo,hi,format,pac,stride,fast}=context;
  const n=rows.length;
  if(!n) return;
  const bytes=regions.byteLength+984*n;
  requireAutoBatch('auto_rtti_type','hex_auto_rtti_type',bytes,(run,buffer,ptr)=>{
    new BigUint64Array(buffer,ptr,regions.length).set(regions);
    const base=ptr+regions.byteLength;
    const addrs=new BigUint64Array(buffer,base,n*123);
    const fields=new Uint32Array(buffer,base,n*246);
    for(let i=0;i<n;++i) {
      const {va,input,encoding}=rows[i];
      addrs[123*i]=va;
      fields[246*i+2]=input.length;
      fields[246*i+3]=encoding==='relative32'?2:encoding==='chained_offset'?1:0;
      new Uint8Array(buffer,base+984*i+448,input.length).set(input);
    }
    if(run(ptr,bytes,0n,image,lo,hi,stride,+(format===6),format || 0,+pac,regions.length/2,n,4+Number(fast))!==0x40000000+n)
      return null;
    for(let i=0;i<n;++i) {
      const p=123*i+2, name=addrs[p];
      if(!name) continue;
      const count=Number(addrs[p+4]);
      if(count>32) return null;
      const locations=fields.slice(2*p+74,2*p+76+count);
      rows[i].data={locations,name,vptr:addrs[p+1],ordinal:addrs[p+2],single:addrs[p+3],
        multiple:Array.from(addrs.subarray(p+5,p+5+count))};
    }
    return true;
  });
}

export function typeReader(reader, records, known, numeric, context, incomplete) {
  const {symbols,bind,maxDepth,plan}=context;
  const regions=sectionRanges(reader.entries);
  const cache=new Map(), names=new Map(), parsed=new Map(), active=new Set();
  // Each page owns at most 256 roots, 256 bases and their names.
  // Only decoded records survive a page change, so reuse the snapshots.
  const typeBytes=plan.length>=256 ? new Uint8Array(512*536) : null;
  const nameBytes=plan.length>=256 ? new Uint8Array(512*257) : null;
  const pending=new Map(), pendingNames=new Map(), policies=new Map();
  let nextPage=0;
  function prefetch(start) {
    pending.clear();
    pendingNames.clear();
    nextPage=Math.min(start+256,plan.length);
    function queue(batch,va,section,encoding) {
      if(!section || batch.length>=256 || cache.has(va) || pending.has(va)) return;
      const row={...snapshot(reader.entries[section-1],va,536,typeBytes,pending.size),va,encoding};
      pending.set(va,row);
      batch.push(row);
    }
    const roots=[], bases=[];
    for(let i=start;i<nextPage;++i) {
      const item=plan[i];
      if(item) queue(roots,item.type,item.typeSection,item.encoding);
    }
    decodeTypes(roots,regions,context);
    // A base can live outside this page or have no vtable at all. Prefetch
    // one bounded generation, without committing lookup order or encoding.
    for(const {data,encoding} of roots) {
      if(!data) continue;
      queue(bases,data.single,data.locations[1],encoding);
      for(let i=0;i<data.multiple.length;++i)
        queue(bases,data.multiple[i],data.locations[2+i],encoding);
    }
    decodeTypes(bases,regions,context);
    for(const {data} of pending.values()) {
      if(!data || names.has(data.name) || pendingNames.has(data.name)) continue;
      const row=snapshot(reader.entries[data.locations[0]-1],data.name,257,nameBytes,pendingNames.size);
      if(row) pendingNames.set(data.name,row);
    }
    const spellings=Array.from(pendingNames.values());
    for(let i=0;i<spellings.length;i+=256) decodeNames(spellings.slice(i,i+256));
  }
  function descriptor(va,encoding,section) {
    if(cache.has(va)) return cache.get(va);
    let row=pending.get(va);
    if(!row || row.encoding!==encoding || !current(row)) {
      const input=snapshot(reader.entries[section-1],va,536);
      if(!input) return null;
      row={...input,va,encoding};
      decodeTypes([row],regions,context);
    }
    const data=row.data;
    if(data && !names.has(data.name)) {
      let entry=pendingNames.get(data.name);
      if(!entry || !current(entry)) {
        entry=snapshot(reader.entries[data.locations[0]-1],data.name,257);
        if(entry) decodeNames([entry]);
      }
      names.set(data.name,entry?.info);
    }
    const info=data && names.get(data.name);
    const value=info ? {...data,info} : null;
    cache.set(va,value);
    return value;
  }
  function policy(symbol) {
    const text=symbol || '';
    // REG-RTTI-BATCH: a bind resolver may switch modes after the first
    // symbol. The next identical symbol must still fail closed in JS mode.
    if(typeof text==='string' && policies.has(text)) {
      if(getEngineMode()==='js') autoWasmRequired('auto_rtti_bases','hex_auto_rtti_bases');
      return policies.get(text);
    }
    const name=encoder.encode(text);
    const size=name.length || 1;
    const result=requireAutoBatch('auto_rtti_bases','hex_auto_rtti_bases',size,(run,buffer,ptr)=>{
      const target=new Uint8Array(buffer,ptr,size);
      target[0]=0;
      target.set(name);
      const selected=run(ptr,size,-1,-1)-0x40000000;
      return selected<0 || selected>255 ? null : selected;
    });
    if(typeof text==='string' && policies.size<128 && text.length<=1024) policies.set(text,result);
    return result;
  }
  function lookupSymbol(desc) {
    try {
      return desc.ordinal ? bind?.(Number(desc.ordinal)-1) : desc.vptr && symbols?.nameAt?.(desc.vptr);
    } catch (error) {
      if (error?.code==='AUTO_WASM_REQUIRED') throw error;
      return null;
    }
  }
  function read(va,encoding,section,depth=0,index=-1) {
    if(index>=nextPage) prefetch(index);
    if (active.has(va)) incomplete();
    if (parsed.has(va)) return parsed.get(va);
    if (depth>=maxDepth) incomplete();
    if (depth>maxDepth) return null;
    const desc = descriptor(va,encoding,section);
    if (!desc) { parsed.set(va,null); return null; }
    const available = (a,i) => known.has(a) || numeric?.has(Number(a)) || descriptor(a,encoding,desc.locations[i]);
    const single = !!(desc.single && available(desc.single,1));
    const multiple = desc.multiple.length && desc.multiple.every((a,i)=>available(a,i+2));
    const availability=Number(single)+2*Number(!!multiple);
    const kind=(policy(lookupSymbol(desc))>>>(2*availability))&3;
    const bases = kind===1 ? [desc.single] : kind===2 ? desc.multiple : [];
    const record = {...desc.info,namespacePath:desc.info.namespacePath.slice(),_id:records.length,
      rttiVa:va,baseIds:[],baseClassNames:[],baseRttiVas:bases};
    records.push(record);
    parsed.set(va,record);
    active.add(va);
    for (let i=0;i<bases.length;++i) {
      const value = read(bases[i],encoding,desc.locations[kind+i],depth+1);
      if (value) {
        record.baseIds.push(value._id);
        record.baseClassNames.push(value.className);
      }
    }
    active.delete(va);
    return record;
  }
  return read;
}


// Use the same collision policy for growth and insertion. Keep the old
// chain heads, since they are global slot positions, not new row numbers.
export function reindexSlots(oldKeys,oldHeads,keys,heads,count) {
  const n=oldKeys.length, slots=keys.length, size=8*(slots+n);
  requireAutoBatch('auto_rtti_rehash','hex_auto_rtti_index',size,(run,buffer,ptr)=>{
    const words=new Int32Array(buffer,ptr,size/4);
    words.set(oldKeys,2*slots);
    words.set(oldHeads,2*slots+n);
    if (run(ptr,size,n,slots,0xfffffffe,0)!==count) return null;
    keys.set(words.subarray(0,slots));
    heads.set(words.subarray(slots,2*slots));
    return true;
  });
}

// The native projection accepts the same sentinels for a hash bucket
// and a packed method (0 = empty, -1 = pure virtual bind). Returned
// ordinals refer to input positions, even when holes were dropped.
export const SLOT_PAGE_SIZE=65536;
export function projectRankSlots(bounds,columns,n) {
  return projectSlotPage(bounds,columns,n,SLOT_PAGE_SIZE,0,null);
}
function projectSlotPage(bounds,columns,n,capacity,first,result) {
  const domain=result?'auto_rtti_projection':'auto_rtti_rank_slots';
  const size=24+16*n;
  return requireAutoBatch(domain,'hex_auto_rtti_index',size,(run,buffer,ptr)=>{
    new BigUint64Array(buffer,ptr,3).set(bounds);
    const input=new Int32Array(buffer,ptr+24+8*n,n);
    let offset=0;
    for(const column of columns) {
      input.set(column,offset);
      offset+=column.length;
    }
    if(offset!==n) return null;
    const used=run(ptr,size,n,capacity,0xffffffff,first);
    if (used<0 || used>n) return null;
    const addresses=new BigUint64Array(buffer,ptr+24,used);
    const ids=new Uint32Array(buffer,ptr+24+12*n,used);
    // Only the private index can be built during this lease. The rank
    // consumer invokes public getters, so it needs a detached snapshot.
    if(!result) return {addresses:addresses.slice(),ids:ids.slice()};
    for(let i=0;i<used;++i) result.set(addresses[i],ids[i]);
    return true;
  });
}

// Public lazy Map reads can happen long after the arena has been reset.
// Store the native key/ordinal pairs with this one result, never an arena
// view or a cache keyed by mutable external provider identity.
export function projectSlots(keys,image,lo,hi) {
  const result=new Map();
  const bounds=BigUint64Array.of(image,lo,hi);
  for (let first=0;first<keys.length;first+=SLOT_PAGE_SIZE) {
    const input=keys.subarray(first,first+SLOT_PAGE_SIZE);
    projectSlotPage(bounds,[input],input.length,keys.length,first,result);
  }
  return result;
}
