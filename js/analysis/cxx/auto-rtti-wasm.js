// @ts-check
import { sortedWords } from '../auto-structure-wasm.js';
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

function orderRows(rows,va,len,tables) {
  const n = rows.length;
  if (!n) return tables ? [] : { ids: new Uint32Array(), batches: new Uint32Array() };
  const size = 32*n;
  const input = new Float64Array(3*n);
  rows.forEach((row,i) => {
    input[3*i]=Number(row.start);
    input[3*i+1]=Number(row.end ?? 0);
    input[3*i+2]=0;
  });
  const flags = new Uint32Array(input.buffer);
  rows.forEach((row,i) => { flags[6*i+4]=+!!row.known; });
  return requireAutoBatch('auto_vtable_ranges','hex_auto_vtable_ranges',size,(run,buffer,ptr) => {
    new Uint32Array(buffer,ptr,6*n).set(flags);
    const count = run(ptr,size,n,va,len,tables ? 1 : 2) - (tables ? 0 : 0x40000000);
    if (count<0 || count>n) return null;
    const ids = new Uint32Array(buffer,ptr+24*n,count);
    if (!tables) {
      const groups = new Uint32Array(buffer,ptr+28*n,1)[0];
      if (groups>count || (!groups && count)) return null;
      const plan = new Uint32Array(buffer,ptr,2*count+4*groups).slice();
      return { ids:ids.slice(), spans:plan.subarray(0,2*count), batches:plan.subarray(2*count) };
    }
    const out = new Float64Array(buffer,ptr,3*n);
    return Array.from(ids,id => ({id,start:out[3*id],end:out[3*id+1]}));
  });
}
function rangeOf(f, known, parse) {
  const start = typeof f==='bigint' ? f : parse(f?.start ?? f?.va ?? f?.addr ?? f?.address);
  let end = parse(f?.end);
  const size = parse(f?.size);
  if (start!=null && end==null && size>0n) end=start+size;
  return {start:start ?? NaN,end,known:known?.has(start)};
}

export function automaticReferences(opts,classes,tableMap,codeBytes,textVa,parse) {
  const functions = Array.from(opts.functions || [],f => rangeOf(f,opts.cxxRtti.byFunction,parse));
  const ranges = orderRows(functions,Number(textVa),codeBytes.length,false);
  const tables = Array.from(tableMap.keys(),start => ({start}));
  const ordered = orderRows(tables,0,0,true);
  const addresses = BigUint64Array.from(ordered,r => BigInt(r.start));
  const tableClasses = ordered.map(r => tableMap.get(r.start));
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
  // Worst case one reference per instruction. Limit both covered bytes and
  // summed range lengths to avoid overrunning output even for nested ranges.
  const limit = 256*1024;
  let state = new BigUint64Array(33);
  const hits = new Map();
  function scan(first,last,lo,hi,capacity,split) {
    const n = last-first, v = addresses.length, length = hi-lo;
    const size = (33+n+v+capacity)*8+length;
    const va = textVa+BigInt(lo);
    const pairs = requireAutoBatch('auto_vtable_refs','hex_auto_vtable_refs',size,(run,buffer,ptr) => {
      const words = new BigUint64Array(buffer,ptr,33+v);
      words.set(state);
      words.set(addresses,33);
      const spans = new Uint32Array(buffer,ptr+8*(33+v),2*n);
      if (split) { spans[0]=0; spans[1]=length; }
      else spans.set(ranges.spans.subarray(first*2,last*2));
      new Uint8Array(buffer,ptr+size-length,length).set(codeBytes.subarray(lo,hi));
      const used = run(ptr,size,va,n,v,capacity,length);
      if (used<0 || used>capacity) return null;
      state.set(words.subarray(0,33));
      return new Uint32Array(buffer,ptr+8*(33+v+n),used*2).slice();
    });
    for (let i=0;i<pairs.length;i+=2) {
      const fn = functions[ranges.ids[first+pairs[i]]].start;
      if (!hits.has(fn)) hits.set(fn,[]);
      const group = tableClasses[pairs[i+1]];
      if (Array.isArray(group)) for (const id of group) hits.get(fn).push(id);
      else hits.get(fn).push(group);
    }
  }
  const batches = ranges.batches;
  for (let p=0,first=0;p<batches.length;p+=4) {
    const last=batches[p], lo=batches[p+1], hi=batches[p+2], capacity=batches[p+3];
    state.fill(0n);
    for (let offset=lo;offset<hi;offset+=limit)
      scan(first,last,offset,Math.min(hi,offset+limit),capacity,hi-lo>limit);
    first=last;
  }
  for (const [fn,ids] of hits) owners.add(fn,ids.length,put => {
    for (const id of ids) put(id,0,0);
  });
  owners.flush();
  return {addedByFunction,stats:{scannedFunctions:ranges.ids.length,resolvedUnique,resolvedShared,elapsedMs:0}};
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
    rows[i]={type,table,encoding,count:countOf(v.entryCount) ?? 0};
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
      row.limit=result[i];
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

export function indexSlots(state) {
  let start = 0;
  while (start<state.slotCount) {
    if (state.htCount>=state.htLimit) state.rehash();
    const slots = state.htKey.length;
    const n = Math.min(state.slotCount-start,state.htLimit-state.htCount,196608);
    const size = 8*(slots+n);
    state.htCount = requireAutoBatch('auto_rtti_index','hex_auto_rtti_index',size,(run,buffer,ptr) => {
      const words = new Int32Array(buffer,ptr,size/4);
      words.set(state.htKey);
      words.set(state.htHead,slots);
      words.set(state.slotFnOff.subarray(start,start+n),slots*2);
      const count = run(ptr,size,n,slots,start,state.htCount);
      if (count<0 || count>slots) return null;
      state.htKey.set(words.subarray(0,slots));
      state.htHead.set(words.subarray(slots,slots*2));
      const links = words.subarray(slots*2+n);
      if (state.slotPack) {
        for (let j=0;j<n;++j) state.slotPack[(start+j)*2]=links[j];
      } else state.slotNext.set(links,start);
      return count;
    });
    start+=n;
  }
}
export function compactOwners(state,types,vtIds,vtOffsets,primary,slot,shared) {
  const owners = nativeOwners(types.map(t => t.baseIds),1,(h,id,index,ids) => {
    primary[h]=id;
    slot[h]=index;
    if (ids) shared.set(h,sortedWords(Array.from(ids,i=>types[i].className), true));
  });
  const {slotPack,slotNext,slotVtIdArr,slotIdxArr,htHead,htKey} = state;
  const next = p => slotPack ? slotPack[2*p] : slotNext[p];
  for (let h=0;h<htKey.length;++h) {
    if (!htKey[h]) continue;
    let count=0;
    for (let p=htHead[h];p>=0;p=next(p)) ++count;
    owners.add(h,count,put => {
      for (let p=htHead[h];p>=0;p=next(p)) {
        const vt = slotPack ? slotPack[2*p+1]>>>16 : slotVtIdArr[p];
        const index = slotPack ? slotPack[2*p+1]&65535 : slotIdxArr[p];
        put(vtIds[vt],index,vtOffsets[vt]);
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
function readAt(section, address, limit) {
  if (!section) return null;
  const offset = section.fileOffset + Number(address-section.va);
  return section.bytes.subarray(offset,Math.min(offset+limit,section.fileOffset+section.fileSize));
}
function readName(section, address) {
  const input = readAt(section,address,257);
  if (!input) return null;
  return requireAutoBatch('auto_rtti_name','hex_auto_rtti_name',17000,(run,buffer,ptr) => {
    new Uint8Array(buffer,ptr+2,input.length).set(input);
    const result = run(ptr,17000,input.length);
    if (result<0 || result>33) return null;
    if (!result) return false;
    const parts = new Uint32Array(buffer,ptr+16704,66);
    const text = new Uint8Array(buffer,ptr+304,parts[1]);
    const className = decoder.decode(text);
    const paths = Array.from({length:result-1},(_,i) => {
      const start = parts[2*i+2];
      return decoder.decode(text.subarray(start,start+parts[2*i+3]));
    });
    return {mangledName:decoder.decode(input.subarray(0,parts[0])),className,
      shortClassName:paths.pop() || className,namespacePath:paths};
  });
}

export function typeReader(reader, records, known, numeric, context, incomplete) {
  const {image,lo,hi,format,pac,stride,symbols,bind,fast,maxDepth} = context;
  const regions = sectionRanges(reader.entries);
  const cache = new Map(), names = new Map(), parsed = new Map(), active = new Set();
  function descriptor(va, encoding, section) {
    if (cache.has(va)) return cache.get(va);
    const input = readAt(reader.entries[section-1],va,536);
    if (!input) return null;
    const kind = encoding==='relative32' ? 2 : encoding==='chained_offset' ? 1 : 0;
    const fmt = !kind && format===6 ? 0 : format || 0;
    const skip = regions.byteLength, bytes = skip+432+input.length;
    const data = requireAutoBatch('auto_rtti_type','hex_auto_rtti_type',bytes,(run,buffer,ptr) => {
      new BigUint64Array(buffer,ptr,regions.length).set(regions);
      new Uint8Array(buffer,ptr+skip+432,input.length).set(input);
      const status = run(ptr,bytes,va,image,lo,hi,stride,kind,fmt,+pac,skip/16,input.length,2|+(fast && kind===1));
      if (status<0) return null;
      if (!status) return false;
      const out = new BigUint64Array(buffer,ptr+skip,37);
      const locations=new Uint32Array(buffer,ptr+skip+296,2+Number(out[4])).slice();
      return {locations,name:out[0],vptr:out[1],ordinal:out[2],single:out[3],multiple:Array.from(out.subarray(5,5+Number(out[4])))};
    });
    if (data && !names.has(data.name)) names.set(data.name,readName(reader.entries[data.locations[0]-1],data.name));
    const name = data && names.get(data.name);
    const value = name ? {...data,info:name} : null;
    cache.set(va,value);
    return value;
  }
  function lookupSymbol(desc) {
    try {
      return desc.ordinal ? bind?.(Number(desc.ordinal)-1) : desc.vptr && symbols?.nameAt?.(desc.vptr);
    } catch (error) {
      if (error?.code==='AUTO_WASM_REQUIRED') throw error;
      return null;
    }
  }
  function read(va,encoding,section,depth=0) {
    if (active.has(va)) incomplete();
    if (parsed.has(va)) return parsed.get(va);
    if (depth>=maxDepth) incomplete();
    if (depth>maxDepth) return null;
    const desc = descriptor(va,encoding,section);
    if (!desc) { parsed.set(va,null); return null; }
    const available = (a,i) => known.has(a) || numeric?.has(Number(a)) || descriptor(a,encoding,desc.locations[i]);
    const single = !!(desc.single && available(desc.single,1));
    const multiple = desc.multiple.length && desc.multiple.every((a,i)=>available(a,i+2));
    const name = encoder.encode(lookupSymbol(desc) || '');
    const size = name.length || 1;
    const kind = requireAutoBatch('auto_rtti_bases','hex_auto_rtti_bases',size,(run,buffer,ptr) => {
      const target = new Uint8Array(buffer,ptr,size);
      target[0]=0;target.set(name);
      const selected = run(ptr,size,+single,+multiple);
      return selected<0 ? null : selected;
    });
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

// Public lazy Map reads can happen long after the arena has been reset.
// Store the native key/ordinal pairs with this one result, never an arena
// view or a cache keyed by mutable external provider identity.
export function projectSlots(keys,image,lo,hi) {
  const result=new Map();
  const bounds=BigUint64Array.of(image,lo,hi);
  for (let first=0;first<keys.length;first+=65536) {
    const n=Math.min(keys.length-first,65536), size=24+16*n;
    const input=keys.subarray(first,first+n);
    const page=requireAutoBatch('auto_rtti_projection','hex_auto_rtti_index',size,(run,buffer,ptr)=>{
      new BigUint64Array(buffer,ptr,3).set(bounds);
      new Int32Array(buffer,ptr+24+8*n,n).set(input);
      const used=run(ptr,size,n,keys.length,0xffffffff,first);
      if (used<0 || used>n) return null;
      return {addresses:new BigUint64Array(buffer,ptr+24,used).slice(),
        ids:new Uint32Array(buffer,ptr+24+12*n,used).slice()};
    });
    for (let i=0;i<page.ids.length;++i) result.set(page.addresses[i],page.ids[i]);
  }
  return result;
}
