// @ts-check
import { getEngineMode } from '../core/hex-engine-bridge.js';
import { autoWasmRequired, queryOwnerTable, requireAutoBatch, withOwnerTable } from '../core/wasm-auto-batch.js';

// REG-LARGE-GAME-GRAPH. Address columns (17 bytes per function), 98304
// edges and a call window of more than 48K rows share the 8 MiB scratch.
// kGraphNodes in auto_links.cpp and auto_tree.cpp is the same bound.
export const CALL_GRAPH_NODE_LIMIT = 393216;

function call(input, op, n = 0, m = 0, flags = 0, length = input.length) {
  return columns(op,n,m,flags,[input],data=>data.slice(0,length));
}

// Copy each typed column once. Numeric entries reserve output or scratch
// bytes, never input. All provider reads finish before borrowing memory.
function columns(op,n,m,flags,parts,read) {
  const inputs=parts.map(x=>typeof x==='number' ? x : new Uint8Array(x.buffer,x.byteOffset,x.byteLength));
  const bytes=inputs.reduce((sum,x)=>sum+(typeof x==='number' ? x : x.length),0);
  return requireAutoBatch('auto_structure.'+op,'hex_auto_structure',bytes,(run,memory,ptr)=>{
    const data=new Uint8Array(memory,ptr,bytes);
    let pos=0;
    for (const x of inputs) {
      if (typeof x==='number') pos+=x;
      else {
        data.set(x,pos);
        pos+=x.length;
      }
    }
    if (run(ptr,bytes,op,n,m,flags)) return null;
    return read(new Uint32Array(memory,ptr,bytes/4),memory,ptr,run);
  });
}

export function address(value, permissive = false) {
  let a;
  if (typeof value === 'bigint') a = value;
  else if (Number.isSafeInteger(value)) a = BigInt(value);
  else if (typeof value === 'string' && value.trim() && (permissive || /^(?:0[xX][\da-fA-F]+|\d+)$/.test(value.trim()))) {
    try { a = BigInt(value); } catch { return null; }
  }
  return a != null && a >= 0n && a <= 0xffffffffffffffffn ? a : null;
}

export function executableRegions(regions,override,parse) {
  let state = new Uint32Array(8);
  const total = regions.length+1;
  for (let first = 0; first < total; first += 4096) {
    const n = Math.min(4096,total-first);
    const input = new Uint32Array(8+6*n);
    input.set(state);
    const values = new BigUint64Array(input.buffer);
    for (let i = 0; i < n; ++i) {
      const r = first+i === regions.length ? override : regions[first+i];
      if (!r) continue;
      const vm = parse(r.vmAddr ?? r.address ?? r.va), size = parse(r.size);
      const valid = vm != null && vm <= 0xffffffffffffffffn;
      values[4+3*i] = valid ? vm : 0n;
      values[5+3*i] = size > 0xffffffffffffffffn ? 0xffffffffffffffffn : size ?? 0n;
      input[12+6*i] = +(r.exec === true) | (r.zerofill === true ? 2 : 0) |
        (r.section === '__text' || r.section === '.text' ? 4 : 0) | (valid ? 8 : 0) | (!r.zerofill ? 16 : 0);
    }
    state = call(input,27,n,first,+(first+n === total),8);
  }
  const values = new BigUint64Array(state.buffer);
  const defaultExec = state[4] ? regions[state[4]-1] : null;
  return {defaultExec,primaryExec:state[7] ? override : defaultExec,
    textLo:state[6] ? values[0] : null,textHi:state[6] ? values[1] : null};
}

export function sectionPolicies(rows, fileOnly, rttiOnly) {
  const policies = new Uint32Array(rows.length);
  for (let start = 0; start < rows.length; start += 4096) {
    const n = Math.min(4096,rows.length-start);
    const input = new Uint32Array(n*11);
    const bytes = new Uint8Array(input.buffer);
    const field = (pos,cap,name) => {
      bytes[pos] = Math.min(255,name.length);
      for (let i = 0; i < cap-1 && i < name.length; ++i)
        bytes[pos+1+i] = Math.min(255,name.charCodeAt(i));
    };
    for (let i = 0; i < n; ++i) {
      const {region,seg,sec} = rows[start+i];
      input[11*i] = +(region.write === true);
      field(44*i+4,16,seg);
      field(44*i+20,24,sec);
    }
    policies.set(call(input,24,n,0,+fileOnly | (rttiOnly ? 2 : 0),n),start);
  }
  return policies;
}

// SymbolIndex supplies the authoritative region and provenance records.
// The native batch intersects evidence, topology and loader window bounds.
export function symbolWindowEnds(sym, first, n, keys = null) {
  if (!Number.isInteger(n) || n<1 || n>8192 || !Number.isInteger(first) || first<0 || first+n>sym.funcs.length)
    autoWasmRequired('auto_structure.26','hex_auto_structure');
  const starts=sym.funcs.subarray(first,first+n), last=first+n-1;
  let tail=last;
  // REG-WINDOW-RUN. A duplicate run may continue on the next page.
  if (sym.funcs[last+1]===starts[n-1]) {
    const index=sym[nativeIndex] ?? {bound,directories:new WeakMap()};
    tail=index.bound(sym.funcs,starts[n-1],true)-1;
  }
  const next=sym.funcs[tail+1], table=sym.funcEnds;
  const count=tail<table?.length ? n : Math.max(0,Math.min(n-1,(table?.length ?? 0)-first));
  const declared=table instanceof BigUint64Array && tail===last ? table.subarray(first,first+count)
    : BigUint64Array.from({length:count},(_,i)=>table[i===n-1 ? tail : first+i] ?? 0n);
  const header=new Uint32Array([count,+(next!=null),0,0]);
  new BigUint64Array(header.buffer)[1]=next ?? 0n;
  const regions=bands(sym.functionRegions);
  const map=sym._functionProvenanceMap, overrides=sym._functionProvenanceOverrides;
  const topology=sym.functionTopologyEnds.size ? sym.functionTopologyEnds : null;
  const extras=[];
  for (let i=0; i<n; ++i) {
    const j=i===n-1 ? tail : first+i;
    const key=keys || map || overrides || topology ? String(starts[i]) : null;
    if (keys) keys[i]=key;
    const cap=topology?.get(key);
    // REG-WINDOW-COLUMNS. A materialized map is authoritative even
    // on misses. An override of null masks the original loader evidence.
    const value=(map ?? overrides)?.get(key);
    const evidence=map || value!==undefined ? value : sym._rawFunctionProvenance?.[j];
    const window=evidence?.analysisWindow, contracts=evidence?.loaderEntryContracts;
    if (!window && cap==null) continue;
    let flags=cap!=null ? 64 : 0, lo, hi;
    if (window) {
      if (window.kind === 'elf-loader-entry-section') flags |= 32;
      if (Array.isArray(contracts)) {
        if (contracts.includes('DT_INIT')) flags |= 128;
        if (contracts.includes('DT_FINI')) flags |= 256;
      }
      const section = window.sectionIndex == null ? 0 : Number(window.sectionIndex);
      if (Number.isSafeInteger(section) && section >= 0) flags |= 512;
      lo = address(window.start,true);
      hi = window.end === 1n << 64n ? window.end : address(window.end,true);
      if (lo != null && hi != null) {
        flags |= 1024;
        if (hi === 1n << 64n) flags |= 2048;
      }
    }
    extras.push(BigInt(i) | (BigInt(flags)<<32n),cap ?? 0n,lo ?? 0n,hi ?? 0n);
  }
  // REG-SYMBOL-EXCLUSIVE. Only pages with a carry need expanded BigInts.
  const parts=[header,starts,declared,BigUint64Array.from(extras),regions,8*Math.ceil(n/64)];
  const output=columns(26,n,regions.length/6,3,parts,data=>data.slice(0,2*n+Math.ceil(n/32)));
  const ends=new BigUint64Array(output.buffer,0,n), high=output.subarray(2*n);
  if (!high.some(Boolean)) return ends;
  return Array.from(ends,(end,i)=>high[i>>>5] & (1<<(i&31)) ? 1n<<64n : end);
}

export function symbolOrder(scores) {
  const n = scores.length;
  const input=scores instanceof Float64Array ? scores : Float64Array.from(scores);
  return columns(25,n,0,0,[input,4*n],p=>p.slice(2*n));
}

// Runs are private snapshots. Each native merge reports how much of
// each window was consumed, so no comparison or tie rule lives here.
function mergeRuns(runs, combine, flags = 0) {
  while (runs.length > 1) {
    const next = [];
    for (let i = 0; i < runs.length; i += 2)
      next.push(i + 1 < runs.length ? combine(runs[i], runs[i + 1], flags) : runs[i]);
    runs = next;
  }
  return runs[0];
}

function merge(a, b, flags) {
  const result = new Uint32Array(a.length + b.length);
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const left = a.subarray(i, i + 262136), right = b.subarray(j, j + 262136);
    const size = left.length + right.length;
    // Both runs are already private snapshots. Copy the proven prefix
    // directly into its destination without round-tripping the input.
    columns(1,size/8,left.length/8,flags|1,[8,left,right,size*4],data=>{
      const l = data[0] * 8, r = data[1] * 8;
      if (l > left.length || r > right.length || !(l + r)) return null;
      result.set(data.subarray(2 + size, 2 + size + l + r), i + j);
      i += l;
      j += r;
      return true;
    });
  }
  result.set(a.subarray(i), i + j);
  result.set(b.subarray(j), i + j);
  return result;
}

function sortPage(rows, flags) {
  return columns(1,rows.length/8,0,flags,[8,rows,rows.byteLength],page=>{
    rows.set(page.subarray(2,2+rows.length));
    return rows;
  });
}

// Wire rows hold an unsigned address, four integer handles and a scalar.
export function ordered(items, flags = 0) {
  const runs = [];
  // Two columns of 32-byte rows fit a 4 MiB lease. The second
  // column is workspace only and never crosses the bridge.
  const width = flags & 2 ? 16384 : 65535;
  for (let start = 0; start < items.length; start += width) {
    const n = Math.min(width, items.length - start);
    const input = new Uint32Array(n * 8);
    const va = new BigUint64Array(input.buffer), values = new Float64Array(input.buffer);
    for (let i = 0; i < n; ++i) {
      const item = items[start + i], p = 8 * i;
      va[p / 2] = item.va;
      input[p + 2] = item.group;
      input[p + 3] = item.offset;
      input[p + 4] = start + i;
      input[p + 5] = item.kind;
      if (flags & 24) va[p / 2 + 3] = item.site ?? 0n;
      else values[p / 2 + 3] = item.value;
    }
    runs.push(sortPage(input,flags));
  }
  return mergeRuns(runs,merge,flags) ?? new Uint32Array(0);
}

export function sortObjects(items, mode = 0) {
  const rows = ordered(items, mode), result = [];
  for (let i = 0; i < rows.length; i += 8) result.push(items[rows[i + 4]]);
  return result;
}

// REG-STRUCTURE-GROUPS. Only private snapshots containing primitive
// strings or integer addresses may be packed directly in the lease.
function addressPage(groups,n,result,limit=0) {
  const m=groups.length, header=(m+1)&~1, bytes=header*4+16*n;
  requireAutoBatch('auto_structure.43','hex_auto_structure',bytes,(run,memory,ptr)=>{
    const ends=new Uint32Array(memory,ptr,m), keys=new BigUint64Array(memory,ptr+header*4,n);
    for (let i=0, at=0;i<m;++i) {
      keys.set(groups[i],at);
      ends[i]=at+=groups[i].length;
    }
    if (run(ptr,bytes,43,n,m,limit)) return null;
    for (let i=0;i<m;++i) result.push(Array.from(keys.subarray(i ? ends[i-1] : 0,ends[i])));
    return true;
  });
}

function wordPage(groups,n,units,unique,result) {
  const m=groups.length, bytes=4*(m+7*n+Math.ceil(units/2));
  requireAutoBatch('auto_structure.44','hex_auto_structure',bytes,(run,memory,ptr)=>{
    const data=new Uint32Array(memory,ptr,m+n), chars=new Uint16Array(memory,ptr+4*(m+n),units);
    let at=0, used=0;
    for (let i=0;i<m;++i) {
      for (const key of groups[i]) {
        data[m+at++]=key.length;
        for (let j=0;j<key.length;++j) chars[used++]=key.charCodeAt(j);
      }
      data[i]=at;
    }
    if (run(ptr,bytes,44,n,m,+unique) || data[m-1]>n) return null;
    for (let i=0, first=0, pos=0;i<m;++i) {
      const group=groups[i], keys=[];
      if (data[i]<pos || data[i]>data[m-1]) return null;
      for (;pos<data[i];++pos) {
        const index=data[m+pos]-first;
        if (index<0 || index>=group.length) return null;
        keys.push(group[index]);
      }
      result.push(keys);
      first+=group.length;
    }
    return true;
  });
}

function sortedGroups(groups,words,unique=0) {
  const result=[], limit=words ? 65536 : 250000;
  let page=[], n=0, units=0;
  function flush() {
    if (!page.length) return;
    if (words) wordPage(page,n,units,unique,result);
    else addressPage(page,n,result,unique);
    page=[];
    n=units=0;
  }
  for (const group of groups) {
    const keys=unique===4 ? group : Array.from(group);
    let size=0;
    for (let i=0;i<keys.length;++i) {
      if (words) {
        if (typeof keys[i]!=='string') autoWasmRequired('auto_structure.44','name');
        size+=keys[i].length;
      } else if (typeof keys[i]!=='bigint') keys[i]=BigInt.asUintN(64,keys[i]);
    }
    if (page.length>=16384 || n+keys.length>limit || units+size>1000000) flush();
    if (keys.length>limit || size>1000000) {
      if (unique===4) {
        // REG-HUB-SAMPLES. A long-name page may not fit op 44. Merge
        // unique words first, then select their ordinals with op 43.
        const names=sortedWords(keys,true), selected=[];
        addressPage([names.map((_,i)=>BigInt(i))],names.length,selected,4);
        result.push(selected[0].map(i=>names[Number(i)]));
      } else result.push(words ? sortedWords(keys,!!unique) : Array.from(addressOrder(keys)[nativeIndex].keys));
      continue;
    }
    page.push(keys);
    n+=keys.length;
    units+=size;
  }
  flush();
  return result;
}

export function sortedWordGroups(groups,unique=false) {
  return sortedGroups(groups,true,Number(!!unique));
}

// REG-TREE-LAZY-ADDRESS-COLUMN. The caller already owns a private
// typed snapshot. Keep both input and output unboxed.
export function sortedAddressColumn(column) {
  // REG-TREE-KEYS-ONLY. For a single radix window the ordinal
  // column is needed only in scratch. Longer merges use it for ties.
  const n=column.length;
  if (!n) return column;
  if (n<=524287) return columns(28,n,0,5,[8,column,8*n],(_,memory,ptr)=>
    new BigUint64Array(memory,ptr+8,n).slice());
  return addressOrder(column)[nativeIndex].keys;
}

export function sortedAddressGroups(groups) {
  return sortedGroups(groups,false);
}

// WASM sorts each window, merges the proven prefix and reports both read
// cursors. JS owns only the windows and the original strings for each ID.
function mergeNames(keys, split, unique, result) {
  let units = 0;
  for (const key of keys) units += key.length;
  const n = keys.length, input = new Uint32Array(3 + 3 * n + Math.ceil(units / 2));
  const chars = new Uint16Array(input.buffer, (3 + 3 * n) * 4);
  let used = 0;
  keys.forEach((key, i) => {
    input[3 + n + 2 * i] = used;
    input[4 + n + 2 * i] = key.length;
    for (let j = 0; j < key.length; ++j) chars[used++] = key.charCodeAt(j);
  });
  const out = requireAutoBatch('auto_tree.19', 'hex_auto_tree', input.byteLength, (run, memory, ptr) => {
    const data = new Uint32Array(memory, ptr, input.length);
    data.set(input);
    if (run(ptr, input.byteLength, 19, n, split, Number(unique)) !== 0) return null;
    return data.slice(0, 3 + n);
  });
  for (let k = 0; k < out[2]; ++k) result.push(keys[out[k + 3]]);
  return out;
}

export { sortedWords as lexical };
export function sortedWords(source, unique = false) {
  const keys = Array.from(source);
  for (const key of keys) if (typeof key!=='string') autoWasmRequired('auto_structure.44','name');
  if (!keys.length) return keys;
  function endOfBatch(list, start) {
    let stop = start, units = 0;
    while (stop < list.length && stop < start + 8192 && units < 240000) units += list[stop++].length;
    return stop;
  }
  function merge(a, b) {
    let i = 0, j = 0;
    const result = [];
    while (i < a.length && j < b.length) {
      const u = endOfBatch(a, i), v = endOfBatch(b, j);
      const out = mergeNames(a.slice(i, u).concat(b.slice(j, v)), u - i, unique, result);
      i += out[0];
      j += out[1];
    }
    return result.concat(a.slice(i), b.slice(j));
  }
  const runs = [];
  for (let i = 0; i < keys.length;) {
    let end=i, units=0;
    while (end<keys.length && end-i<65536 && units+keys[end].length<=1000000)
      units+=keys[end++].length;
    if (end===i) {
      // Retain op 2's full single-key capacity for unusually long names.
      const key=keys[end++];
      const input=new Uint32Array(6+Math.ceil(key.length/2));
      input[1]=key.length;
      const chars=new Uint16Array(input.buffer,24);
      for (let j=0;j<key.length;++j) chars[j]=key.charCodeAt(j);
      call(input,2,1,key.length,0,3);
      runs.push([key]);
    } else {
      const page=i===0 && end===keys.length ? keys : keys.slice(i,end);
      wordPage([page],page.length,units,unique,runs);
    }
    i=end;
  }
  return mergeRuns(runs,merge) ?? [];
}

function symbolRanges(o) {
  const src = o.functions;
  if (!src) return [];
  // wasm-suite supplies the canonical table, including nested extents.
  if (Array.isArray(src) && src[Symbol.for('hex.normalizedFunctions')]) return src;
  const rows = new Map();
  function add(raw, end, size) {
    const va = address(raw);
    if (va == null) return;
    const row = rows.get(va);
    if (!row || (row.end == null && row.size == null)) {
      rows.set(va, { va, end: address(end), size: address(size) });
    }
  }
  function list(entries) {
    for (const item of entries || []) {
      if (item && typeof item === 'object') add(item.start ?? item.va ?? item.addr ?? item.address, item.end, item.size);
      else add(item, null, null);
    }
  }
  function provider(input) {
    const funcs = input.funcs || [], ends = input.funcEnds?.length === funcs.length ? input.funcEnds : [];
    for (let i = 0; i < funcs.length; ++i) add(funcs[i], ends[i], null);
    for (const key of ['functionList', 'functions']) {
      try {
        const data = typeof input[key] === 'function' ? input[key](null, Math.max(funcs.length, 500000)) : input[key];
        if (data?.[Symbol.iterator]) list(data);
      } catch (error) { if (error?.code === 'AUTO_WASM_REQUIRED') throw error; }
    }
  }
  if (Array.isArray(src) || src instanceof BigUint64Array) list(src);
  else {
    if (src.symbols && typeof src.functionRange === 'function') provider(src.symbols);
    provider(src);
  }
  const ordered = sortObjects(Array.from(rows.values()));
  const ranges = [];
  for (let base = 0; base < ordered.length; base += 16384) {
    const n = Math.min(16384, ordered.length - base);
    const data = new Uint32Array(2 + 8 * n);
    const va = new BigUint64Array(data.buffer);
    va[0] = address(o.textHi) ?? 0n;
    for (let i = 0; i < n; ++i) {
      const row = ordered[i + base], p = 1 + 4 * i;
      let provided;
      if (typeof src.functionRange === 'function' && row.end == null) {
        try { provided = src.functionRange(row.va); }
        catch (error) { if (error?.code === 'AUTO_WASM_REQUIRED') throw error; }
      }
      va[p] = row.va;
      va[p + 1] = row.end ?? address(provided?.end) ?? 0n;
      va[p + 2] = row.size ?? address(provided?.size) ?? 0n;
      va[p + 3] = ordered[i + base + 1]?.va ?? 0n;
    }
    const out = new BigUint64Array(call(data, 4, n).buffer);
    for (let i = 0; i < n; ++i) ranges.push({ start: out[1 + 4 * i], end: out[2 + 4 * i] });
  }
  return ranges;
}

// Resolve PC-relative sites in ordered table windows. Later ranges can
// supersede earlier enclosing functions, so every window sees the hits.
export function resolveSites(sites, o, visit) {
  if (!sites.length) return;
  const ranges = symbolRanges(o);
  if (!ranges.length) return;
  siteResolver(ranges,o.textVa)(sites,visit);
}

// One normalized provider snapshot per synchronous link operation.
// The next operation must see any changes to the caller's range table.
export function siteResolver(ranges,textVa) {
  // REG-SITE-WINDOW: no range row is repacked for each hit window.
  // Keep bounded pages for very large provider tables. The consumer
  // runs only once scratch has been released.
  const width=196608;
  function pack(first,count) {
    const keys=new BigUint64Array(2*count);
    for (let i=0;i<count;++i) {
      const row=ranges[first+i];
      keys[i*2]=row.start;
      keys[i*2+1]=row.end ?? 0n;
    }
    return keys;
  }
  let table, resident;
  return function resolve(sites,visit) {
    if (!table && ranges.length<=width) table=pack(0,ranges.length);
    for (let base=0;base<sites.length;base+=32768) {
      const n=Math.min(32768,sites.length-base);
      // REG-SITE-RESIDENT. Small one-off lookups keep op 3; streaming
      // pages reuse the exact packed ranges for this resolver only.
      if (table && (resident || (ranges.length>=4096 && n>=8192))) {
        resident ??= {rows:new Uint32Array(table.buffer),data:new Uint32Array(0)};
        const page=new BigUint64Array(1+n);
        page[0]=address(textVa) ?? 0n;
        for (let i=0;i<n;++i) page[i+1]=sites[base+i].off;
        const count=table.length/2;
        const hits=withOwnerTable(resident,page.byteLength,47,(run,memory,ptr,offset)=>{
          new BigUint64Array(memory,ptr+offset,page.length).set(page);
          if (run(ptr,offset+page.byteLength,47,n,count,0)) return null;
          return new Uint32Array(memory,ptr+offset+8,n).slice();
        });
        for (let i=0;i<n;++i) if (hits[i]) {
          if (hits[i]>count) autoWasmRequired('auto_structure.47','ordinal');
          const index=hits[i]-1;
          visit(table[index*2],sites[base+i].hit,true,index);
        }
        continue;
      }
      const state=new Uint32Array(2+6*n);
      const input=new BigUint64Array(state.buffer);
      input[0]=address(textVa) ?? 0n;
      for (let i=0;i<n;++i) input[1+3*i]=sites[base+i].off;
      for (let first=0;first<ranges.length;first+=width) {
        const count=Math.min(width,ranges.length-first);
        streamPage(3,state,table ?? pack(first,count),n,count,first);
      }
      const out = new BigUint64Array(state.buffer);
      for (let i = 0; i < n; ++i) if (state[6 + i * 6]) visit(out[2 + 3 * i], sites[base + i].hit, true, state[7 + i*6]-1);
    }
  };
}

// Only the carry and the compact output column leave scratch. Snapshot
// provider data before taking the lease and keep all row handles private.
function streamPage(op,state,page,n,m,flags,size=null,tail=0) {
  return columns(op,n,m,flags,[state,page,tail],data=>{
    const used=size ? size(data) : 0;
    if (used<0 || used>page.length) return null;
    state.set(data.subarray(0,state.length));
    return size ? data.slice(state.length,state.length+used) : true;
  });
}

function methodsOf(rtti) {
  const names = new Map(), events = [], links = rtti?.byFunction;
  const fast = typeof links?._forEachPrimary === 'function';
  function nameId(raw) {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) return 0;
    if (!names.has(name)) names.set(name, names.size + 1);
    return names.get(name);
  }
  for (const c of rtti?.classes || []) {
    const id = nameId(c?.className);
    if (!id || fast) continue;
    for (const m of c.methods || []) {
      const va = address(m?.fnVa ?? m?.va ?? m?.addr);
      if (va == null) continue;
      const link = links instanceof Map ? links.get(va) : null;
      events.push({va,group:id,kind:id,offset:+(m.isPrimaryOwner===false),ref:link ? link.primaryOwner ?? '' : null});
    }
  }
  if (fast) {
    links._forEachPrimary((va, owner) => {
      const id = nameId(owner);
      if (id) events.push({va,group:0,kind:id,value:0});
    });
  } else {
    for (const [key, link] of links instanceof Map ? links : Object.entries(links || {})) {
      const va = address(link?.fnVa ?? key);
      if (va != null) {
        const id = nameId(link?.primaryOwner);
        if (id) events.push({va,group:id,kind:id,value:0});
      }
    }
  }
  return { names, events };
}

function methodLinks(source, count) {
  const { names, events } = source;
  const owners = new Map();
  // REG-AUTO-FIELD. Sorting gives every identity one contiguous run.
  // Carry only its last key and acceptance flag between native pages.
  for (const event of events) {
    if (event.value==null) event.value=event.ref==null ? 0 : names.get(event.ref) ?? 0xffffffff;
  }
  const keys = ordered(events,64);
  const state = new Uint32Array(4 + ((count+1)&~1));
  const selected = new Uint32Array(events.length);
  for (let start=0; start<events.length; start+=16384) {
    const n = Math.min(16384,events.length-start);
    const page=keys.subarray(start*8,(start+n)*8);
    const out=streamPage(37,state,page,n,count,0,()=>n);
    for (let i=0; i<n; ++i) selected[page[i*8+4]]=out[i];
  }
  for (let i=0; i<events.length; ++i) if (selected[i]) {
    const { va } = events[i];
    if (!owners.has(va)) owners.set(va, []);
    owners.get(va).push(selected[i]);
  }
  const counts = state.subarray(4,count+4);
  return { owners, counts };
}

// REG-FIELD-RAW. Only private snapshots enter the lease. The native
// sort reuses the raw access and owner columns as temporary storage.
function fieldPage(rows, start, n, owners, handles) {
  const bytes = 4 * (2 + 8 * owners + Math.max(14 * n + owners, 8 * owners));
  return requireAutoBatch('auto_structure.48', 'hex_auto_structure', bytes, (run, memory, ptr) => {
    const data = new Uint32Array(memory, ptr, bytes / 4);
    const base = ptr + 8 + 32 * owners;
    const addresses = new BigUint64Array(memory, base, 7 * n);
    const values = new Float64Array(memory, base, 7 * n);
    const raw = new Uint8Array(memory, base, 56 * n);
    const words = new Uint32Array(memory, base, 14 * n + owners);
    let end = 0;
    for (let i = 0; i < n; ++i) {
      const r = rows[start + i], k = 56 * i + 40;
      addresses[7 * i] = r.va;
      values[7 * i + 1] = r.offset;
      values[7 * i + 2] = r.disp;
      values[7 * i + 3] = r.width;
      words[14 * i + 8] = handles.get(r.hint) || 0;
      words.set(r.ids, 14 * n + end);
      words[14 * i + 9] = end += r.ids.length;
      raw[k] = r.flags;
      raw[k + 1] = Math.min(255, r.kind.length);
      for (let j = 0; j < 10 && j < r.kind.length; ++j) raw[k + 2 + j] = Math.min(255, r.kind.charCodeAt(j));
    }
    if (run(ptr, bytes, 48, n, owners, handles.get('float') ?? 0) || data[0] > owners) return null;
    return data.slice(2, 2 + 8 * data[0]);
  });
}

function fieldRows(o, owners) {
  const rows = [], sites = [], dictionary = new Set();
  const number = v => typeof v === 'bigint' || typeof v === 'number' ? Number(v) : NaN;
  function visit(va, rec, rmw) {
    const ids = owners.get(va);
    if (!ids || !rec || typeof rec !== 'object') return;
    // Only fetch a fallback property when needed. Provider getters can
    // be expensive or unavailable, including typeHint on float RMW hits.
    let offset, disp;
    if (rmw) { disp = rec.disp; if (disp == null) offset = rec.offset; }
    else { offset = rec.offset; if (offset == null) disp = rec.disp; }
    const isFloat = rmw && rec.isFloat === true;
    const typeHint = isFloat ? null : rec.typeHint, { kind, width } = rec;
    if (isFloat) dictionary.add('float');
    const hint = typeof typeHint === 'string' ? typeHint.trim() : '';
    if (hint) dictionary.add(hint);
    const flags = +rmw | +isFloat << 1 | +(offset != null) << 2 | +(disp != null) << 3;
    const row = { va, ids, flags, hint, kind: typeof kind === 'string' ? kind.trim() : '',
      offset: number(offset), disp: number(disp), width: typeof width === 'number' ? width : 0 };
    if (ids.length <= 32768) rows.push(row);
    else for (let i = 0; i < ids.length; i += 32768) rows.push({ ...row, ids: ids.slice(i, i + 32768) });
  }
  const data = o.accessesByFunc;
  for (const [raw, records] of data instanceof Map ? data : Object.entries(data || {})) {
    const va = address(raw);
    if (va != null && Array.isArray(records)) for (const rec of records) visit(va, rec, false);
  }
  for (const source of [o.rmw, o.x86Rmw]) {
    const hits = Array.isArray(source) ? source : source?.hits;
    if (!Array.isArray(hits)) continue;
    for (const hit of hits) {
      const va = address(hit?.funcVa ?? hit?.fnVa);
      if (va != null) visit(va, hit, true);
      else {
        const off = address(hit?.loadOff);
        if (off != null) sites.push({ off, hit });
      }
    }
  }
  resolveSites(sites, o, visit);
  const hints = sortedWords(dictionary);
  const handles = new Map(hints.map((s, i) => [s, i + 1]));
  const runs = [];
  for (let start = 0; start < rows.length;) {
    let end = start, count = 0;
    while (end < rows.length && count + rows[end].ids.length <= 32768) count += rows[end++].ids.length;
    runs.push(fieldPage(rows, start, end - start, count, handles));
    start = end;
  }
  return { hints, orderedRows: mergeRuns(runs, merge, 4) ?? new Uint32Array(0) };
}

function aggregate(o) {
  const source = methodsOf(o.cxxRtti);
  const input = new Uint32Array(6);
  new Float64Array(input.buffer)[0] = typeof o.maxClasses === 'number' ? o.maxClasses : NaN;
  input[2] = (o.cxxRtti?.truncated === true ? 1 : 0) | (o.cxxRtti?.completeness === 'partial' ? 2 : 0) |
    (o.rmw?.truncated === true ? 4 : 0) | (o.x86Rmw?.truncated === true ? 8 : 0);
  input[3] = source.names.size;
  const policy = call(input, 5);
  const layouts = new Map();
  const stats = { classesProcessed: policy[4], classesWithFields: 0, totalFields: 0 };
  const report = { layouts, completeness: policy[2] ? 'partial' : 'complete', truncated: !!policy[5], stats };
  if (!policy[4]) return report;
  const names = Array.from(source.names.keys());
  const { owners, counts } = methodLinks(source, policy[4]);
  const { hints, orderedRows } = fieldRows(o, owners);
  const state = new Uint32Array(1056 + (hints.length + 1 & ~1));
  for (let start = 0; start < orderedRows.length; start += 8192 * 8) {
    const rows = orderedRows.subarray(start, start + 8192 * 8);
    const n = rows.length / 8, last = Number(start + rows.length === orderedRows.length);
    const out = columns(7, n, hints.length, last, [state, rows, 96 * (n + 1)], data => {
      if (data[1055] > n + 1) return null;
      state.set(data.subarray(0, state.length));
      const base = state.length + rows.length;
      return data.slice(base, base + 24 * state[1055]);
    });
    const values = new BigUint64Array(out.buffer);
    for (let j = 0; j < state[1055]; ++j) {
      const p = j * 24;
      const id = out[p] - 1, className = names[id];
      if (!layouts.has(className)) layouts.set(className, { className, methodCount: counts[id], fields: [] });
      layouts.get(className).fields.push({
        offset: out[p + 1], width: out[p + 2] || null, reads: out[p + 3], writes: out[p + 4],
        typeHint: hints[out[p + 5] - 1] ?? null, confidence: ['low', 'medium', 'high'][out[p + 6]],
        sampleFunctions: Array.from(values.subarray(p / 2 + 4, p / 2 + 4 + out[p + 7])),
      });
    }
  }
  stats.totalFields = state[27];
  stats.classesWithFields = state[28];
  return report;
}

// The graph is an existing ProgramIndex, not a flat input file. WASM asks
// for additional lookups in stages. None of the callbacks run under a lease.
function settings(o) {
  const data = new Uint32Array(20);
  const {
    maxFanInAbsolute = 500, maxFanInRatio = 0.01, maxClusters = 24,
    maxMembersPerHub = 80, maxSubClusters = 3, minHubBytes = 512,
  } = o;
  new Float64Array(data.buffer).set([
    typeof maxFanInAbsolute === 'number' ? maxFanInAbsolute : NaN,
    typeof maxFanInRatio === 'number' ? maxFanInRatio : NaN,
    Number(o.program?.symbols?.functionCount || 0),
    typeof maxClusters === 'number' ? maxClusters : NaN, maxMembersPerHub, maxSubClusters, minHubBytes,
  ]);
  return call(data, 8);
}

function exact(program, va) {
  return typeof program.symbols?.isFunctionStart === 'function'
    ? program.symbols.isFunctionStart(va) === true : program.functionStartOf(va) === va;
}

// REG-CLUSTER-COLUMNS. A custom isFunctionStart may reject a real
// start or admit an alias. Keep those callbacks, and provider site reads,
// outside the resident table lease. Only native, sorted columns qualify.
function clusterColumns(ctx,base,n) {
  const {program}=ctx, sym=program.symbols, standard=Symbol.for('hex.standardRanges');
  if (!program[nativeIndex] || !program[standard] || !sym?.[standard] ||
      !sym[Symbol.for('hex.standardStarts')] || !sym[nativeIndex] ||
      !(program.refFrom instanceof BigUint64Array) || !(program.refTo instanceof BigUint64Array) ||
      !(sym.funcs instanceof BigUint64Array) || sym.funcs.length<4096) return null;
  const table=sym[nativeIndex].extents(sym);
  if (!fitsOwnerTable(table)) return null;
  if (ctx.checkedTable!==table) {
    ctx.sorted=orderedAddresses(sym.funcs);
    ctx.checkedTable=table;
  }
  if (!ctx.sorted) return null;
  const targets=program.refTo.subarray(base,base+n), sites=program.refFrom.subarray(base,base+n);
  const bytes=8+16*n;
  return withOwnerTable(table,bytes,45,(run,memory,ptr,offset)=>{
    const addr=ptr+offset;
    const keys=new BigUint64Array(memory,addr+8,n), owners=new BigUint64Array(memory,addr+8+8*n,n);
    keys.set(targets);
    owners.set(sites);
    if (run(ptr,offset+bytes,45,n,table.rows.length/10,table.data.length/6)) return null;
    const used=new Uint32Array(memory,addr,1)[0];
    if (used>n) return null;
    return {keys:keys.slice(0,used),owners:owners.slice(0,used)};
  });
}

function referenceRequests(ctx,base,n) {
  const {program,rtti}=ctx;
  const columns=clusterColumns(ctx,base,n);
  const requests=[];
  if (columns) {
    const {keys,owners}=columns;
    for (let i=0;i<keys.length;++i) {
      const from=owners[i], owner=rtti.get(from)?.primaryOwner;
      if (owner) requests.push({va:keys[i],from,owner});
    }
    return requests;
  }
  const input = new Uint32Array(n * 6);
  const values = new BigUint64Array(input.buffer);
  for (let i = 0; i < n; ++i) {
    const raw = program.refTo[base + i];
    values[3 * i] = raw;
    input[6 * i + 4] = Number(exact(program, raw));
  }
  const targets = call(input, 9, n);
  const addresses = new BigUint64Array(targets.buffer);
  const selected = [], sites = [];
  for (let i = 0; i < n; ++i) {
    const lookup = targets[6 * i + 5], target = addresses[3 * i + 1];
    if (!lookup || (lookup === 2 && !exact(program, target))) continue;
    selected.push(target);
    sites.push(program.refFrom[base+i]);
  }
  const resolved=program[nativeIndex]?.ownersFor(program,sites);
  for (let i=0; i<sites.length; ++i) {
    const target=selected[i];
    const from=resolved ? resolved[i] : program.functionStartOf(sites[i]);
    const owner = from == null ? null : rtti.get(from)?.primaryOwner;
    if (owner) requests.push({ va: target, from, owner });
  }
  return requests;
}

function readReferences(ctx, base, n) {
  const { program, hubs, excluded, config } = ctx;
  const requests=referenceRequests(ctx,base,n);
  if (!requests.length) return;
  const table = new Uint32Array(20 + requests.length * 12);
  table.set(config);
  const va = new BigUint64Array(table.buffer);
  requests.forEach((entry, i) => {
    const range = program.functionRange(entry.va), p = 10 + i * 6;
    va[p] = entry.va;
    va[p + 1] = entry.from;
    va[p + 2] = range?.start ?? 0n;
    va[p + 3] = range?.end ?? 0n;
    table[p * 2 + 8] = 1;
    table[p * 2 + 9] = program.callCountOf(entry.va);
  });
  const candidates = call(table, 10, requests.length);
  const pending = new Map();
  requests.forEach((entry, i) => {
    const pos = 20 + i * 12;
    if (candidates[pos + 11] !== 2) return;
    const count = hubs.get(entry.va)?.directCalleeCount ?? pending.get(entry.va) ??
      program.calleesOf(va[pos / 2 + 2], va[pos / 2 + 3], 100)?.length ?? 0;
    pending.set(entry.va, count);
    candidates[pos + 10] = count;
  });
  const result = call(candidates, 10, requests.length);
  const sizes = new BigUint64Array(result.buffer), changed = new Set();
  requests.forEach((entry, i) => {
    const pos = 20 + i * 12;
    if (result[pos + 11] === 1) excluded.set(entry.va, result[pos + 9]);
    if (result[pos + 11] !== 3) return;
    if (!hubs.has(entry.va)) hubs.set(entry.va, {
      va: entry.va, size: Number(sizes[pos / 2 + 3]), directCalleeCount: result[pos + 10],
      anchors: [], anchorFns: [],
    });
    const hub = hubs.get(entry.va);
    changed.add(hub);
    hub.anchors.push(entry.owner);
    hub.anchorFns.push(entry.from);
  });
  // Only four distinct samples per column survive into the next page.
  const batch = Array.from(changed);
  const names = sortedGroups(batch.map(h => h.anchors), true, 4);
  const functions = sortedGroups(batch.map(h => h.anchorFns), false, 4);
  batch.forEach((hub, i) => { hub.anchors = names[i]; hub.anchorFns = functions[i]; });
}

function readCallees(program, va) {
  const range = program.functionRange(va);
  if (!range || range.end == null || range.end <= range.start) return [];
  return program.calleesOf(range.start, range.end, 40) || [];
}

function expand(ctx, hub) {
  const { program, rtti, config, excluded } = ctx;
  const limit = config[15], header = 10 + limit * 6;
  let state = new Uint32Array(header);
  state[4] = limit;
  state[7] = config[14];
  new BigUint64Array(state.buffer).set([hub.va, hub.va]);
  while (limit && !state[8]) {
    if (!ctx.spend()) return null;
    const edges = readCallees(program, new BigUint64Array(state.buffer)[1]);
    const table = new Uint32Array(header + edges.length * 8);
    table.set(state);
    const va = new BigUint64Array(table.buffer);
    for (let i = 0; i < edges.length; ++i) {
      const target = address(edges[i]?.addr, true);
      const p = header + i * 8;
      va[p / 2] = target ?? 0n;
      table[p + 7] = Number(target == null || rtti.has(target));
    }
    const requests = call(table, 11, edges.length);
    for (let i = 0; i < edges.length; ++i) {
      const p = header + i * 8;
      if (requests[p + 7] !== 2) continue;
      const target = va[p / 2], range = program.functionRange(target);
      table[p + 6] = program.callCountOf(target);
      va[p / 2 + 1] = range?.start ?? 0n;
      va[p / 2 + 2] = range?.end ?? 0n;
    }
    const out = call(table, 11, edges.length, 1);
    for (let i = 0; i < edges.length; ++i) {
      const p = header + i * 8;
      if (out[p + 7] === 4) excluded.set(va[p / 2], out[p + 6]);
    }
    state = out.slice(0, header);
  }
  const members = [], citations = [];
  const sorted = new BigUint64Array(state.buffer);
  for (let i = 0; i < state[9]; ++i) {
    if (!ctx.spend()) break;
    const va = sorted[5 + i * 3];
    members.push({ va, hops: state[14 + i * 6], size: Number(sorted[6 + i * 3]) });
    for (const edge of readCallees(program, va)) {
      const helper = address(edge?.addr, true);
      if (helper != null) citations.push({ helper, member: i, callers: program.callCountOf(helper) });
    }
  }
  const n = citations.length;
  const input = new Uint32Array(10 + n * 15);
  new Float64Array(input.buffer, 0, 1)[0] = hub.size;
  input[4] = config[14];
  input[5] = members.length;
  input[6] = config[16];
  const addresses = new BigUint64Array(input.buffer, 0, 5 + 2 * n);
  citations.forEach((entry, i) => {
    addresses[5 + i * 2] = entry.helper;
    input[12 + i * 4] = entry.member;
    input[13 + i * 4] = entry.callers;
  });
  const out = call(input, 12, n);
  for (let i = 0; i < out[8]; ++i) {
    const entry = citations[out[10 + 14 * n + i]];
    excluded.set(entry.helper, entry.callers);
  }
  if (members.length !== state[9] || !out[7]) return null;
  const result = new BigUint64Array(out.buffer, 0, 5 + n * 7), subClusters = [];
  for (let i = 0; i < out[7]; ++i) {
    const p = 10 + n * 8 + i * 6, memberVas = [];
    for (let j = 0; j < out[p + 2]; ++j)
      memberVas.push(members[out[12 + 4 * (n + out[p + 4] + j)]].va);
    subClusters.push({ helperVa: result[p / 2], totalCallers: out[p + 3], memberVas, sharedCount: out[p + 2] });
  }
  return {
    hubVa: hub.va, hubSize: hub.size, directCalleeCount: hub.directCalleeCount,
    anchors: hub.anchors, anchorFns: hub.anchorFns,
    memberCount: members.length, members, subClusters,
    score: new Float64Array(out.buffer, 0, 2)[1],
  };
}

function clusters(o, spendBudget) {
  const { program, cxxRtti, budget } = o;
  const config = settings(o), rtti = cxxRtti?.byFunction;
  if (!(rtti instanceof Map) || !rtti.size || !program?.refFrom || !program.refTo?.length ||
      typeof program.functionStartOf !== 'function' || typeof program.functionRange !== 'function' ||
      typeof program.calleesOf !== 'function' || typeof program.callCountOf !== 'function') {
    return { clusters: [], stats: { hubsFound: 0, clustersFound: 0 } };
  }
  let partial = false;
  function spend() {
    if (!spendBudget(budget, 1)) partial = true;
    return !partial;
  }
  const hubs = new Map(), excluded = new Map(), rows = [];
  const ctx = { program, rtti, config, hubs, excluded, spend };
  const len = Math.min(program.refFrom.length, program.refTo.length);
  for (let base = 0; base < len && !partial; base += 8192) {
    const chunk = Math.min(8192, len - base);
    let n = 0;
    if (budget) { while (n < chunk && spend()) ++n; }
    else n = chunk;
    if (n) readReferences(ctx, base, n);
  }
  for (const hub of sortObjects(Array.from(hubs.values()))) {
    if (partial) break;
    const item = expand(ctx, hub);
    if (item) rows.push({ va: item.hubVa, group: item.memberCount, value: item.score, item });
  }
  const sorted = sortObjects(rows, 2);
  const totals = call(config, 8, rows.length);
  const excludedHighFanIn = sortObjects(Array.from(excluded, ([va, callCount]) => ({ va, callCount })))
    .map(({ va, callCount }) => ({ addr: va, callCount }));
  return {
    clusters: sorted.slice(0, totals[18]).map(row => row.item),
    excludedHighFanIn, partial, reason: partial ? 'budget' : null,
    stats: {
      hubsFound: hubs.size, clustersFound: rows.length, truncatedClusters: totals[19],
      excludedHighFanInCount: excludedHighFanIn.length, fanInThreshold: totals[14],
    },
  };
}

// REG-AUTO-SECTION-WINDOWS. The engine receives untruncated 64-bit
// extents and length-prefixed ASCII names. A long or non-ASCII name
// cannot match a prefix. Only accepted views borrow the source bytes.
function constSections(image) {
  if (!Array.isArray(image?.sections) || !(image.bytes instanceof Uint8Array)) return [];
  const { sections, bytes }=image, out=[];
  for (let start=0;start<sections.length;start+=4096) {
    const chunk=sections.slice(start,start+4096);
    const packet=new Uint32Array(2+chunk.length*14);
    const wide=new BigUint64Array(packet.buffer);
    const ascii=new Uint8Array(packet.buffer);
    const field=(pos,cap,value)=>{
      if (value.length>=cap) return;
      for (let i=0;i<value.length;++i) {
        const c=value.charCodeAt(i);
        if (c>127) return;
        ascii[pos+1+i]=c;
      }
      ascii[pos]=value.length;
    };
    wide[0]=BigInt(bytes.length);
    const records=[];
    for (let i=0;i<chunk.length;++i) {
      const sec=chunk[i];
      const seg=typeof sec?.segment==='string'?sec.segment:'';
      const name=typeof sec?.name==='string'?sec.name:'';
      const off=address(sec?.fileOffset,true), size=address(sec?.fileSize??sec?.size,true);
      wide[1+i*7]=off??0xffffffffffffffffn;
      wide[2+i*7]=size??0n;
      field(24+i*56,16,seg);
      field(40+i*56,24,name);
      records.push({seg,name,off,size,sec});
    }
    const selected=call(packet,22,chunk.length,0,0,chunk.length);
    for (let i=0;i<chunk.length;++i) if (selected[i]) {
      const {seg,name,off,size,sec}=records[i];
      if (selected[i]!==1 || off==null || size==null || size<16n || off+size>wide[0])
        autoWasmRequired('auto_structure.22','range');
      out.push({name:seg && !name.startsWith(seg+'.')?seg+'.'+name:name,
        bytes:bytes.subarray(Number(off),Number(off+size)),va:sec.address??sec.va??null});
    }
  }
  return out;
}

export const autoStructure = Object.freeze({ aggregate, clusters, constSections });

// Staged analysis requests at most 64 starters. Keep only those rows and
// their display strings while streaming the function list into the engine.
export function starterBatch(limit) {
  if (!Number.isInteger(limit) || limit<1 || limit>64) autoWasmRequired('auto_structure.13', 'limit');
  const capacity = 8192;
  const rows = new Uint32Array(2 + 6*(limit+capacity));
  const va = new BigUint64Array(rows.buffer);
  let pending = [], retained = [];
  function flush() {
    if (!pending.length) return;
    const data = call(rows.subarray(0,2+6*(limit+pending.length)),13,pending.length,limit);
    const next=[];
    for (let i=0; i<data[0]; ++i) {
      const p=2+i*6, source=data[p+2];
      const item=source<limit ? retained[source] : pending[source-limit];
      next.push({ ...item, score:data[p+5] });
      data[p+2]=i;
    }
    rows.set(data.subarray(0,2+6*limit));
    retained=next;
    pending=[];
  }
  return {
    add(item, size, evidence) {
      const addr=address(item.vaHex);
      if (addr===null) autoWasmRequired('auto_structure.13', 'address');
      const index=limit+pending.length, p=2+6*index;
      va[p/2]=addr;
      rows[p+2]=index;
      rows[p+3]=Math.min(512,size);
      rows[p+4]=evidence;
      pending.push(item);
      if (pending.length===capacity) flush();
    },
    finish() { flush(); return retained; },
  };
}

export function globalReferenceBatches(ranges, counted = false) {
  if (ranges.length>196607) autoWasmRequired('auto_structure.14', 'range_count');
  const count=ranges.length, base=2+4*count;
  const input=new Uint32Array(base);
  const values=new BigUint64Array(input.buffer);
  for (const [i,r] of ranges.entries()) {
    if (typeof r.lo!=='bigint' || address(r.lo)===null || typeof r.hi!=='bigint' || r.lo>=r.hi || r.hi>0x10000000000000000n) autoWasmRequired('auto_structure.14', 'range');
    values[1+2*i]=r.lo;
    values[2+2*i]=r.hi-1n;
  }
  return refs => {
    if (!(refs instanceof BigUint64Array) || refs.length>32768) autoWasmRequired('auto_structure.14', 'references');
    // REG-REF-COUNTS: copy just the directory, input and emitted rows.
    // Older engines ignore flag 1 and emit one pair per hit. Only a
    // tagged response contains counts, even with extra scratch reserved.
    const n=refs.length;
    return columns(14,n,count,+counted,
      [input,refs,(counted ? 16 : 8)*n],data=>{
        const width=2+(data[1]>>>31), size=data[1]&0x7fffffff;
        if (data[0]>count || size>n || (!counted && width!==2)) return null;
        input[0]=data[0];
        const start=base+2*n, hits=data.slice(start,start+width*size);
        return counted ? {hits,width} : hits;
      });
  };
}

export function referenceWindow(values, start, end) {
  if (values instanceof BigUint64Array) return values.subarray(start, end);
  const batch = new BigUint64Array(end-start);
  for (let i=start; i<end; ++i) {
    const va = address(values[i]);
    if (va===null) autoWasmRequired('auto_structure.14', 'address');
    batch[i-start] = va;
  }
  return batch;
}

// Keep native projections local to one overview. Only built-in index types
// opt in, so a foreign provider retains its identity, private fields and
// callback semantics. Never install a mode bit on the shared manual index.
const nativeIndex = Symbol.for('hex.autoIndex');
export function autoIndices(program, symbols) {
  function wrap(source) {
    if (!source?.[Symbol.for('hex.indexType')] || source[nativeIndex]) return source;
    const index = Object.create(source);
    const state = { stringUsers, callCounts, targetCounts, ownersFor, referenceGroups, rangePage, bound, exactRows, edges, order: addressOrder, region, extents, owner, messages, countKinds,
      directories: new WeakMap(), exact: new WeakMap(), generation: source.gen };
    Object.defineProperty(index, nativeIndex, { value: state });
    return index;
  }
  const sym = wrap(symbols);
  const scoped = wrap(program);
  if (scoped !== program) {
    Object.defineProperties(scoped, {
      symbols: { value: program.symbols === symbols ? sym : wrap(program.symbols) },
      _byCallTo: { value: null, writable: true },
      _byRefTo: { value: null, writable: true },
      _objcMsgSendIdx: { value: null, writable: true },
    });
  }
  return { program: scoped, symbols: sym };
}

// REG-INDEX-TRAFFIC. Wasm emits (last row, count) once per distinct
// target. Keep the ordered handles on this query's scoped index only.
function visitRuns(values, visit) {
  const width=262143;
  let carry=0;
  for (let base=0;base<values.length;base+=width) {
    const n=Math.min(width,values.length-base), last=base+n===values.length;
    const keys=values instanceof BigUint64Array ? values.subarray(base,base+n+Number(!last))
      : BigUint64Array.from(values.slice(base,base+n+Number(!last)));
    const runs=columns(40,n,carry,+last,[8,keys,8*(n+Number(last))],header=>{
      if (header[0]>2*n || (header[0]&1) || header[1]>base+n || (last && header[1])) return null;
      carry=header[1];
      return header.slice(4+2*n,4+2*n+header[0]);
    });
    for (let i=0;i<runs.length;i+=2) {
      const end=runs[i], count=runs[i+1];
      if (end>=n || !count || count>base+end+1) autoWasmRequired('auto_structure.40','hex_auto_structure');
      visit(keys[end],base+end,count);
    }
  }
}

function exactRows(values) {
  let index=this.exact.get(values);
  if (index) return index;
  index=new Map();
  visitRuns(values,(key,end)=>index.set(key,end));
  this.exact.set(values,index);
  return index;
}

// REG-INDEX-COLD (wasm-auto-structure.test.mjs): one query into a
// million distinct keys must not retain a million BigInt Map entries.
// A directory probe touches up to three pages of 128 keys. Build the
// full run index only for bulk users or after comparable query volume.
function probeBudgetReached(lookup,incoming) {
  return lookup.keys.length<=4096 || ((lookup.probes ?? 0)+incoming)*384>=lookup.keys.length;
}

function frequent(lookup) {
  if (lookup.keys.length>4096) lookup.probes=(lookup.probes ?? 0)+1;
  return probeBudgetReached(lookup,0);
}

function targetCounts(order,bulk=true) {
  if (getEngineMode()==='js') autoWasmRequired('auto_structure.40','hex_auto_structure');
  const lookup=order[nativeIndex];
  if (!lookup.counts) {
    if (!bulk && !frequent(lookup)) return null;
    const counts=new Map();
    if (lookup.ends) {
      let start=0;
      for (const end of lookup.ends) {
        counts.set(lookup.keys[start],end-start);
        start=end;
      }
      lookup.ends=null;
    } else visitRuns(lookup.keys,(key,end,count)=>counts.set(key,count));
    lookup.counts=counts;
  }
  return lookup.counts;
}

function callCounts(program,targets,bulk=true) {
  if (!program[Symbol.for('hex.standardStats')]) return null;
  const order=program._callToOrder();
  if (!order[nativeIndex]) return null;
  // REG-INDEX-COLD (wasm-auto-structure and wasm-auto-summary). Count
  // only live addresses. If this page alone would trigger the histogram,
  // build it once before spending thousands of calls on directory probes.
  const lookup=order[nativeIndex];
  if (!bulk && !lookup.counts) {
    let incoming=0;
    for (const key of targets) if (key!=null) ++incoming;
    if (!incoming) return new Uint32Array(targets.length);
    if (!probeBudgetReached(lookup,incoming))
      return Uint32Array.from(targets,key=>key==null ? 0 : program.callCountOf(key));
  }
  const counts=targetCounts(order);
  return Uint32Array.from(targets,key=>counts.get(key) ?? 0);
}

// REG-ADDRESS-COLUMNS. Copy both native result columns in bulk. Only
// the unconsumed tails stay on the host for the next bounded merge.
function mergeAddressPage(l,r,i,j,keys,order) {
  const left=l.keys.subarray(i,i+131072), right=r.keys.subarray(j,j+131072);
  const n=left.length+right.length;
  const ids=[l.order.subarray(i,i+left.length),r.order.subarray(j,j+right.length)];
  return columns(28,n,left.length,6,[8,left,right,8*n,...ids,4*n],([a,b],memory,ptr)=>{
    if (a>left.length || b>right.length || (a!==left.length && b!==right.length)) return null;
    keys.set(new BigUint64Array(memory,ptr+8+8*n,a+b),i+j);
    order.set(new Int32Array(memory,ptr+8+20*n,a+b),i+j);
    return {a,b};
  });
}

function mergeAddresses(l,r) {
  const length=l.order.length+r.order.length;
  const order=new Int32Array(length), keys=new BigUint64Array(length);
  let i=0,j=0;
  while (i<l.order.length && j<r.order.length) {
    const {a,b}=mergeAddressPage(l,r,i,j,keys,order);
    i+=a;
    j+=b;
  }
  const tail=i===l.order.length ? r : l, offset=tail===r ? j : i;
  order.set(tail.order.subarray(offset),i+j);
  keys.set(tail.keys.subarray(offset),i+j);
  return {keys,order};
}

function addressOrder(values) {
  const source=values instanceof BigUint64Array ? values : BigUint64Array.from(values);
  const width=524287;
  // REG-ADDRESS-DISTINCT. Keep row IDs and the histogram resident
  // through both projections. A high-cardinality page uses radix below.
  const n=source.length, cap=65536;
  if (n>width && 8+8*n+20*cap<=8388608) {
    const result=columns(28,n,0,7,[8,source,20*cap],(data,memory,ptr,run)=>{
      const count=data[0];
      if (!count) return false;
      const order=new Int32Array(memory,ptr+8+4*n,n).slice();
      if (count>cap || run(ptr,data.byteLength,28,n,0,8)) return null;
      const keys=new BigUint64Array(memory,ptr+8,n).slice();
      const ends=data.slice(2+2*n+3*cap,2+2*n+3*cap+count);
      return Object.defineProperty(order,nativeIndex,{value:{keys,ends,state:this}});
    });
    if (result) return result;
  }
  const runs=[];
  for (let base=0;base<source.length;base+=width) {
    const page=source.subarray(base,base+width), n=page.length;
    runs.push(columns(28,n,base,5,[8,page,8*n],(_,memory,ptr)=>({
      keys:new BigUint64Array(memory,ptr+8,n).slice(),
      order:new Int32Array(memory,ptr+8+8*n,n).slice(),
    })));
  }
  const {order,keys}=mergeRuns(runs,mergeAddresses) ?? {order:new Int32Array(),keys:new BigUint64Array()};
  Object.defineProperty(order,nativeIndex,{value:{keys,state:this}});
  return order;
}

// Each directory level is a compact page fence array. Even a two-million
// entry table needs only three page reads for an arbitrary scalar query.
function bound(values, target, upper = false) {
  if (target < 0n) return 0;
  if (target > 0xffffffffffffffffn) return values.length;
  // REG-EXTENT-COLUMNS. Run ordinals are rightmost, even for duplicates.
  const exact=upper ? this.exact?.get(values)?.get(target) : null;
  if (exact!=null && getEngineMode()!=='js') return exact+1;
  let levels = this.directories.get(values);
  const width = 128;
  if (!levels || levels[0].length !== values.length) {
    levels = [values instanceof BigUint64Array ? values : BigUint64Array.from(values)];
    while (levels.at(-1).length > width) {
      const keys = levels.at(-1), fences = new BigUint64Array(Math.ceil(keys.length/width));
      for (let i=0; i<fences.length; ++i) fences[i] = keys[Math.min(keys.length,(i+1)*width)-1];
      levels.push(fences);
    }
    this.directories.set(values,levels);
  }
  return requireAutoBatch('auto_structure.29','hex_auto_structure',8*(width+1),(run,memory,ptr)=>{
    const page = new BigUint64Array(memory,ptr,width+1), head = new Uint32Array(memory,ptr,2);
    let pos = 0;
    for (let i=levels.length-1; i>=0; --i) {
      const pageStart = pos*width, keys = levels[i].subarray(pageStart,pageStart+width);
      page[0] = target;
      page.set(keys,1);
      if (run(ptr,8*(keys.length+1),29,keys.length,0,+upper) || head[0]>keys.length) return null;
      pos = pageStart + head[0];
      if (pos===levels[i].length) return values.length;
    }
    return pos;
  });
}

function bands(regions) {
  if (regions.length>65536) autoWasmRequired('auto_structure.30','hex_auto_structure');
  const input = new BigUint64Array(3*regions.length);
  for (let i=0; i<regions.length; ++i) {
    const r=regions[i];
    if (r.vmAddr!=null) {
      // REG-AUTO-EDGE: [0,0) is empty, whereas an end of 2^64
      // covers UINT64_MAX. Clip the host interval before narrowing.
      if (r.vmAddr>0xffffffffffffffffn || r.vmEnd<=r.vmAddr || r.vmEnd<=0n) continue;
      input[i*3]=r.vmAddr<0n ? 0n : r.vmAddr;
      input[i*3+1]=r.vmEnd;
      input[i*3+2]=r.vmEnd>0xffffffffffffffffn ? 1n : 0n;
    } else {
      input[i*3]=r.start;
      input[i*3+1]=r.end>0xffffffffffffffffn ? 0n : r.end;
      input[i*3+2]=r.maxEnd>0xffffffffffffffffn ? 0n : r.maxEnd;
    }
  }
  return new Uint32Array(input.buffer);
}

function region(regions,addr,ordered=true) {
  if (!regions.length || addr<0n || addr>0xffffffffffffffffn) return null;
  // REG-BAND-REUSE / REG-AUTO-RANGES (wasm-auto-structure). Symbol
  // extents use the innermost band, program pages the first match.
  if (getEngineMode()==='js') autoWasmRequired('auto_structure.30','hex_auto_structure');
  if (ordered && this.regions===regions) {
    const i=this.exact.get(this.starts)?.get(addr);
    if (i!=null) return regions[this.table.rows[10*i+8]-1] ?? null;
  } else if (!ordered && this.rangeRegions?.bounds===regions) {
    const {exact,codes}=this.rangeRegions, code=codes[exact.get(addr)];
    if (code) return code===1 ? null : regions[code-2] ?? null;
  }
  if (this.regionSource!==regions) {
    this.regionData=bands(regions);
    this.regionSource=regions;
  }
  const code=columns(30,1,regions.length,ordered?1:2,[8,BigUint64Array.of(addr),32,this.regionData],p=>p[10]);
  return regions[code-1] ?? null;
}

function extents(sym) {
  if (this.table && this.generation===sym.gen && this.starts===sym.funcs && this.ends===sym.funcEnds &&
      this.regions===sym.functionRegions) return this.table;
  const data=bands(sym.functionRegions);
  const rows=new Uint32Array(10*sym.funcs.length), ends=new BigUint64Array(sym.funcs.length);
  const prefix=new Uint32Array(2);
  for (let first=0; first<sym.funcs.length; first+=8192) {
    const n=Math.min(8192,sym.funcs.length-first);
    // REG-EXTENT-READS (wasm-auto-structure). A getter can return a
    // different end column per row. Stage it in the unused output page.
    const typed=ArrayBuffer.isView(sym.funcs) && sym.funcs instanceof BigUint64Array && !sym.functionTopologyEnds.size;
    let parts,flags=0;
    if (typed) {
      const starts=sym.funcs.subarray(first,first+n+1);
      let count=0;
      for (let i=0;i<n;++i) {
        const end=sym.funcEnds?.[first+i];
        if (end!=null) { ends[first+i]=end; count=i+1; }
      }
      flags=2*count+starts.length-n;
      parts=[prefix,8*(6*n-starts.length-count),starts,ends.subarray(first,first+count),data];
    } else {
      const input=rows.subarray(first*10,(first+n)*10), values=new BigUint64Array(input.buffer,input.byteOffset,5*n);
      for (let i=0; i<n; ++i) {
        const j=first+i, k=5*i, start=sym.funcs[j];
        const cap=sym.functionTopologyEnds.size ? sym.functionTopologyEnds.get(String(start)) : null;
        values[k]=start;
        values[k+1]=sym.funcEnds?.[j] ?? 0n;
        values[k+2]=cap ?? 0n;
        values[k+3]=sym.funcs[j+1] ?? 0n;
        input[2*k+9]=+(cap!=null) | +(j+1<sym.funcs.length)<<1;
      }
      parts=[prefix,input,8*n,data];
    }
    columns(typed ? 50 : 30,n,sym.functionRegions.length,flags,parts,(page,memory,ptr)=>{
      prefix.set(page.subarray(0,2));
      rows.set(page.subarray(2,2+10*n),10*first);
      ends.set(new BigUint64Array(memory,ptr+8+40*n,n),first);
      return true;
    });
  }
  this.starts=sym.funcs;
  this.ends=sym.funcEnds;
  this.regions=sym.functionRegions;
  this.generation=sym.gen;
  return this.table={rows,values:new BigUint64Array(rows.buffer),ends,data};
}

function fitsOwnerTable({rows,data}) {
  return rows.length>=40960 && rows.byteLength+data.byteLength+32768*16<=8388608;
}

function owner(sym, addr, estimate) {
  if (addr>0xffffffffffffffffn) return null;
  if (getEngineMode()==='js') autoWasmRequired('auto_structure.31','hex_auto_structure');
  const exact=this.exactRows(sym.funcs).get(addr);
  if (exact!=null) return estimate ? addr : {start:addr,end:sym._functionEnd(exact),index:exact};
  if (estimate && sym.funcs.length>=4096) {
    const table=this.extents(sym);
    if (fitsOwnerTable(table)) {
      const request=new Uint32Array(4), va=new BigUint64Array(request.buffer);
      va[0]=addr;
      queryOwnerTable(table,request);
      return request[2]===2 ? va[0] : null;
    }
  }
  let stop=this.bound(sym.funcs,addr,true);
  if (!stop) return null;
  const {rows,values,data}=this.extents(sym);
  let flags=+estimate;
  while (stop) {
    const n=Math.min(stop,flags&2 ? 128 : 8), first=stop-n;
    const result=columns(31,n,sym.functionRegions.length,flags,
      [BigUint64Array.of(addr),8,rows.subarray(first*10,stop*10),data],p=>p.slice(0,4));
    if (result[2]) {
      const index=first+result[2]-1;
      const start=values[index*5];
      return estimate ? start : {start,end:values[index*5+1] || null,index};
    }
    if (!result[3]) break;
    flags|=2;
    stop=first;
  }
  return null;
}

function messages(program,order,stubs,addresses) {
  let names=[],targets=[],units=0;
  function flush() {
    if (!names.length) return;
    // REG-MSG-COLUMN. Snapshot two code units per target. Only possible
    // matches need the complete spelling and only exact hits leave scratch.
    const n=names.length, bytes=4*(1+2*n+Math.ceil(units/2));
    const found=requireAutoBatch('auto_structure.49','hex_auto_structure',bytes,(run,mem,ptr)=>{
      const data=new Uint32Array(mem,ptr,1+2*n);
      for (let i=0;i<n;++i) data[1+i]=names[i].charCodeAt(1) | names[i].charCodeAt(8)<<16;
      if (run(ptr,4*(1+n),49,n,0,0) || data[0]>n) return null;
      const count=data[0], start=1+n+count;
      const chars=new Uint16Array(mem,ptr+4*start,units);
      let pos=0;
      for (let i=0;i<count;++i) {
        const name=names[data[i+1]];
        data[1+n+i]=name.length;
        for (let j=0;j<name.length;++j) chars[pos++]=name.charCodeAt(j);
      }
      if (count && (run(ptr,4*(start+Math.ceil(pos/2)),49,n,pos,1) || data[0]>count)) return null;
      return data.slice(1,1+data[0]);
    });
    for (const hit of found) {
      const i=hit>>>5, offset=hit&31;
      if (offset===1) addresses.add(targets[i]);
      else {
        const key=names[i].slice(offset);
        if (!stubs.has(key)) stubs.set(key,[]);
        stubs.get(key).push(targets[i]);
      }
    }
    names=[]; targets=[]; units=0;
  }
  for (const addr of targetCounts(order).keys()) {
    const name=program.symbols.nameAt(addr);
    if (!name) continue;
    const text=String(name);
    if (text.length>1048576) autoWasmRequired('auto_structure.49','hex_auto_structure');
    if (units+text.length>1048576 || names.length===262143) flush();
    targets.push(addr); names.push(text); units+=text.length;
  }
  flush();
}

function countKinds(source,first,last,stats) {
  let counts=new Uint32Array(30);
  for (let i=first;i<last;i+=262144) {
    const n=Math.min(last-i,262144);
    const page=source.subarray(i,i+n);
    counts=columns(33,n,0,0,[counts,page instanceof Uint8Array ? page : Uint8Array.from(page),(-n)&3],p=>p.slice(0,30));
  }
  return readKindCounts(counts,stats);
}

export function readKindCounts(counts,stats) {
  const names=['other',null,'adrp','movimm',null,'arith','mul','div','logic','shift','farith','fmul','fconv','simd',
    'load','store','cmp','condbr','branch','call','indcall','ret','csel','atomic',null,'trap',null,'total','numeric','memory'];
  for (let i=0;i<names.length;++i) if (names[i]) stats[names[i]]=counts[i];
  return stats;
}

// A null caller is identified by its site, in a separate namespace.
// Native grouping chooses the first evidence and minimum displayed site.
function edges(records, incoming) {
  const kinds=['address-taken','direct','indirect-resolved','objc-selector-name','tail','vtable-slot'];
  const keys=records.map(entry=>{
    const target=incoming ? entry.from : entry.to;
    return {va:target ?? entry.site ?? 0n, group:target!=null ? 0 : entry.site!=null ? 1 : 2,
      kind:kinds.indexOf(entry.kind), offset:+(entry.site==null), site:entry.site,entry};
  });
  const rows=ordered(keys,8), result=[];
  let carry;
  for (let start=0; start<rows.length; start+=8*16384) {
    const page=rows.subarray(start,start+8*16384);
    const last=start+page.length===rows.length;
    const data=new Uint32Array(2+page.length+(carry?8:0));
    if (carry) data.set(carry,2);
    data.set(page,carry?10:2);
    const out=call(data,34,(data.length-2)/8,+!!carry,+last);
    const values=new BigUint64Array(out.buffer);
    for (let i=0;i<out[0];++i) {
      const p=2+8*i, key=keys[out[p+4]], entry=key.entry;
      entry.count=out[p+3]&0x7fffffff;
      if (!(out[p+3]>>>31) && entry.site!==values[p/2+3]) {
        key.site=entry.site=entry.evidence.site=entry.evidence.insnAddr=values[p/2+3];
        key.offset=0;
      }
      result.push(key);
    }
    if (!last) carry=out.slice(2+8*out[0],10+8*out[0]);
  }
  return sortObjects(result,16).map(key=>key.entry);
}

// REG-AUTO-RANGES (tests/wasm-auto-links.test.mjs). Use existing native
// extents when a graph page aligns exactly with SymbolIndex. Other starts
// and custom providers keep their functionRange callback semantics.
function rangePage(program, nodes, first, count) {
  const standard = Symbol.for('hex.standardRanges');
  const sym = program.symbols;
  const bounds = program._regionBounds;
  if (!program[standard] || !sym?.[standard] || !sym[nativeIndex] ||
      !Array.isArray(bounds) || !count || !(sym.funcs instanceof BigUint64Array) || first+count>nodes.length ||
      first + count > sym.funcs.length) return null;
  const { ends } = sym[nativeIndex].extents(sym);
  const data=bands(bounds), next=+(first+count<sym.funcs.length);
  const starts=sym.funcs.subarray(first,first+count+next);
  const keys=nodes instanceof BigUint64Array ? nodes.subarray(first,first+count)
    : BigUint64Array.from(nodes.slice(first,first+count));
  const out=columns(46,count,bounds.length,next,[starts,keys,data],page=>page.slice(0,count));
  if (!out[0]) return null;
  if (this.rangeRegions?.bounds!==bounds || this.rangeRegions?.funcs!==sym.funcs) {
    this.rangeRegions={bounds,funcs:sym.funcs,exact:sym[nativeIndex].exactRows(sym.funcs),
      codes:new Uint32Array(sym.funcs.length)};
  }
  this.rangeRegions.codes.set(out,first);
  const pageEnds=ends.subarray(first,first+count);
  return Object.assign(i=>({end:pageEnds[i],region:bounds[out[i]-2]?.region || program.region}),
    {ends:pageEnds,codes:out,bounds});
}

// REG-API-BLOCK: external symbol columns may be unsorted. Reject
// binary lookup on such inputs and keep the provider's exact semantics.
// Overlap by one so a discontinuity across two transfers is visible.
export const scanOrderOps = Object.freeze({ ordered:orderedAddresses, order:addressOrder });

export function orderedAddresses(entries,strict=false) {
  for (let i=0;i<entries.length;i+=16384) {
    const n=Math.min(entries.length-i,16385),size=8+8*n;
    const keys=entries instanceof BigUint64Array ? entries.subarray(i,i+n)
      : BigUint64Array.from(entries.slice(i,i+n),row=>row.va);
    const ok=requireAutoBatch('auto_xref','hex_auto_xref',size,(run,memory,ptr)=>{
      new BigUint64Array(memory,ptr+8,n).set(keys);
      if (run(ptr,size,5,n,0)) return null;
      return new Uint32Array(memory,ptr,2)[+strict];
    });
    if (!ok) return false;
  }
  return true;
}

// REG-REF-BLOCK / REG-API-BLOCK. Read each sorted key column once per
// packet. The output overwrites queries only, never the source keys.
export function targetWindows(keys,queries,kinds=null) {
  const n=keys.length, m=queries.length;
  const size=8*(n+m)+(kinds ? 4*Math.ceil(n/4) : 0);
  if (!m || size>8388608 || (kinds && kinds.length!==n)) return null;
  const parts=[keys,queries];
  if (kinds) parts.push(kinds,(-n)&3);
  return columns(41,n,m,+!!kinds,parts,page=>page.slice(2*n,2*(n+m)));
}

// A whole set of one-byte string lookups shares the same reference order
// and extent table. Keep the scalar native path for externally observable
// providers, wider opaque addresses and oversized packets.
function stringUsers(program,addresses,queries) {
  const sym=program.symbols;
  if (!program[Symbol.for('hex.standardRefQueries')] || !program[Symbol.for('hex.standardRanges')] ||
      !sym?.[Symbol.for('hex.standardRanges')] || !sym[nativeIndex] || !sym.funcs.length ||
      !(program.refFrom instanceof BigUint64Array) || !(program.refTo instanceof BigUint64Array) ||
      !queries[0]) return null;
  const targets=new BigUint64Array(queries[0]);
  for (let i=0;i<targets.length;++i) {
    const va=addresses[queries[i+1]];
    if (va>0xffffffffffffffffn) return null;
    targets[i]=va;
  }
  const table=sym[nativeIndex].extents(sym);
  if (!fitsOwnerTable(table)) return null;
  const order=program._refToOrder();
  const bounds=targetWindows(order[nativeIndex].keys,targets);
  if (!bounds) return null;
  for (let i=0;i<bounds.length;i+=2) {
    if (bounds[i]>bounds[i+1] || bounds[i+1]>order.length)
      autoWasmRequired('auto_structure.41','hex_auto_structure');
    if (bounds[i+1]-bounds[i]>32768) return null;
  }
  return stringUserPages(program,order,table,bounds,queries);
}

// REG-REF-PAGES. Split only between queries so a user cap and its
// duplicate history always live in one native packet. Release completed
// packets before packing the next one even on very dense references.
function* stringUserPages(program,order,table,bounds,queries) {
  for (let first=0;first<bounds.length;) {
    let end=first, count=0;
    while (end<bounds.length) {
      const size=bounds[end+1]-bounds[end];
      if (count+size>32768) break;
      count+=size;
      end+=2;
    }
    if (!count) break;
    const rows=new Uint32Array(4*count), sites=new BigUint64Array(rows.buffer);
    let at=0;
    for (let q=first;q<end;q+=2) {
      for (let k=bounds[q];k<bounds[q+1];++k,++at) {
        sites[2*at]=program.refFrom[order[k]];
        rows[4*at+3]=q/2+1;
      }
    }
    queryOwnerTable(table,rows,true);
    const hits=[];
    for (let i=0;i<count;++i) {
      const admitted=rows[4*i+2];
      if (admitted) hits.push({addr:sites[2*i],j:admitted-1,i:queries[rows[4*i+3]]});
    }
    first=end;
    if (hits.length) yield hits;
  }
}

// REG-REF-SITES (wasm-auto-structure.test.mjs). Only the output objects
// and the provider's address handles survive this query.
function referenceGroups(program, order, target, hi, limit, sites) {
  const lookup=order[nativeIndex];
  let first,stop;
  // REG-INDEX-TRAFFIC. Repeated exact lookups used to send two directory
  // paths per string. Reuse the native run handles for one-byte ranges.
  if (hi===target+1n && order.length<=1048576 && (lookup.starts || frequent(lookup))) {
    if (getEngineMode()==='js') autoWasmRequired('auto_structure.40','hex_auto_structure');
    if (!lookup.starts) {
      const starts=new Map(), lengths=new Uint32Array(order.length);
      visitRuns(lookup.keys,(key,end,count)=>{
        const start=end+1-count;
        starts.set(key,start);
        lengths[start]=count;
      });
      lookup.starts=starts;
      lookup.lengths=lengths;
    }
    first=lookup.starts.get(target);
    if (first==null) return {rows:[],limited:false};
    stop=first+lookup.lengths[first];
  } else {
    first=this.bound(lookup.keys,target);
    stop=this.bound(lookup.keys,hi);
  }
  if (stop <= first || !limit) return { rows:[], limited:stop>first };
  const length=stop-first, runs=[], owners=new Array(length);
  for (let base=first;base<stop;base+=32768) {
    const n=Math.min(32768,stop-base);
    const resolved=program.refFrom instanceof BigUint64Array
      ? this.ownersFor(program,program.refFrom,order.subarray(base,base+n)) : null;
    const data=new Uint32Array(8*n), va=new BigUint64Array(data.buffer);
    for (let i=0;i<n;++i) {
      const k=order[base+i], site=program.refFrom[k], ordinal=base+i-first;
      const addr=resolved ? resolved[i] : program.functionStartOf(site);
      owners[ordinal]=addr;
      va[4*i]=addr ?? 0n;
      va[4*i+3]=site;
      data[8*i+2]=+(addr==null);
      data[8*i+4]=ordinal;
      data[8*i+5]=program.refKind[k];
    }
    runs.push(sortPage(data,32));
  }
  const sorted=mergeRuns(runs,merge,32), values=new BigUint64Array(sorted.buffer,sorted.byteOffset);
  const groups=new Uint32Array(3*length), carry=new Uint32Array(8);
  for (let base=0;base<length;base+=16384) {
    const page=sorted.subarray(8*base,8*(base+16384));
    const out=streamPage(35,carry,page,page.length/8,base,length,d=>3*d[6]);
    for (let p=0;p<out.length;p+=3) {
      const at=3*out[p];
      groups[at+1]=out[p+1];
      groups[at+2]=out[p+2];
    }
  }
  const state=new Uint32Array(2), rows=[];
  for (let base=0;base<length && !state[1];base+=65536) {
    const page=groups.subarray(base*3,(base+65536)*3);
    const out=streamPage(36,state,page,page.length/3,Math.min(limit,length),+sites,d=>3*(d[0]-state[0]));
    for (let i=0;i<out.length;i+=3) {
      const size=out[i], start=out[i+2], p=8*start;
      const row={addr:owners[sorted[p+4]],site:values[4*start+3],kind:sorted[p+5],count:out[i+1]};
      if (size) {
        row.sites=[];
        for (let j=0;j<size;++j) row.sites.push(values[4*(start+j)+3]);
      }
      rows.push(row);
    }
  }
  return {rows,limited:!!state[1]};
}

// REG-OWNER-PAGES (wasm-auto-structure.test.mjs). A custom provider can
// observe calls, so only use table snapshots for the standard indices.
function ownersFor(program, sites, order=null) {
  const length=order?.length ?? sites.length;
  const sym=program.symbols, standard=Symbol.for('hex.standardRanges');
  if (!program[standard] || !sym?.[standard] || !sym[nativeIndex] ||
      length<2 || !sym.funcs.length) return null;
  const table=sym[nativeIndex].extents(sym);
  const {rows,data}=table;
  const resident=fitsOwnerTable(table);
  // REG-OWNER-SMALL. A resident query sends just the input sites. Avoid
  // shipping a nonresident table for a handful of exact lookups.
  if (!resident && length<256) return null;
  const out=new Array(length).fill(null);
  for (let base=0; base<length; base+=32768) {
    const n=Math.min(32768,length-base);
    const state=new Uint32Array(4*n), va=new BigUint64Array(state.buffer);
    for (let i=0;i<n;++i) {
      const addr=sites[order ? order[base+i] : base+i];
      if (typeof addr==='bigint' && addr>=0n && addr<=0xffffffffffffffffn) va[i*2]=addr;
      else state[4*i+2]=3;
    }
    if (resident) queryOwnerTable(table,state);
    else {
      // 49152 extents, 32768 requests and 65536 region bands fit 4 MiB.
      const width=Math.min(49152,sym.funcs.length);
      for (let end=sym.funcs.length;end>0;end-=width) {
        const count=Math.min(width,end), start=end-count;
        streamPage(38,state,rows.subarray(start*10,end*10),n,count,sym.functionRegions.length,null,data);
      }
    }
    for (let i=0;i<n;++i) if (state[4*i+2]===2) out[base+i]=va[i*2];
  }
  return out;
}
