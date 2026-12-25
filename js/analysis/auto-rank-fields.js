// @ts-check
import { FieldIndex } from '../fields.js';
import { referenceSpans } from './auto-rank-bounds.js';
import { autoVendorBatch, vendorsOf } from '../vendors.js';
import { presetScopeLexicon } from '../purpose-scope.js';
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { fits, typeCode } from './auto-rank-lookup.js';
import { encodeVendor } from './auto-rank-run.js';
import { goalFlags } from './auto-rank-score.js';

const vendorCache = new WeakMap();
const columnCache = new WeakMap();
const categoryIds = ['battle','character','purchase','item','gacha','login','ads','save','network','ranking','anticheat'];
function category(value) {
  const i = categoryIds.indexOf(value);
  return i === -1 ? 0 : 1 << i;
}

export function autoClassLabels(strings) {
  const n = strings.length, bytes = n * 16;
  if (!n) return [];
  const scores = Float64Array.from(strings, s => s?.score || 0);
  const order = requireAutoBatch('auto_rank_class_refs','hex_auto_rank_class_refs',bytes,(run,buffer,ptr) => {
    new Float64Array(buffer,ptr,n).set(scores);
    const used = run(ptr,bytes,n);
    if (used < 0 || used > n) return null;
    return new Uint32Array(buffer,ptr+8*n,used).slice();
  });
  return Array.from(order,i => ({s:strings[i],m:strings[i]}));
}

// ProgramIndex resolves up to 20 functions per selected label. Its site
// count and the number of possible FieldIndex owners are separate inputs.
// Custom providers can expose only a resolved owner, including a null name.
export function autoClassReferences(selected, program, fields) {
  const spans=referenceSpans(selected.map(item=>item.s));
  const keys=new Map([[null,0]]), pairs=[];
  const raw=fields.ownerOf===FieldIndex.prototype.ownerOf;
  for (const [i,{s}] of selected.entries()) {
    for (const ref of program.functionsReferencing(s.addr,BigInt(spans[i]),20)) {
      if (ref.addr==null) continue;
      if (pairs.length>=800000) autoWasmRequired('auto_rank_class_refs','size');
      const owners=raw ? fields.ownersOf(ref.addr) : null;
      const owner=raw ? owners[0] : fields.ownerOf(ref.addr);
      const name=owner ? owner.className : null;
      if (!keys.has(name)) keys.set(name,keys.size);
      pairs.push(raw ? owners.length : +!!owner,keys.get(name));
    }
  }
  const result=new Map(), n=pairs.length/2;
  if (!n) return result;
  const names=Array.from(keys.keys()), bytes=4*(1+pairs.length+names.length);
  const rows=requireAutoBatch('auto_rank_class_refs','hex_auto_rank_class_refs',bytes,(run,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,bytes/4);
    data[0]=names.length;
    data.set(pairs,1);
    const used=run(ptr,bytes,n|0x80000000);
    if (used<0 || used>n || used>names.length) return null;
    return data.slice(1,1+2*used);
  });
  for (let i=0;i<rows.length;i+=2) result.set(names[rows[i]],rows[i+1]);
  return result;
}

function memberSource(source) {
  return source === 'cxx' ? 1 : source === 'swift' ? 2 : source == null ? 16 : 0;
}
// FieldDetails reserves its metadata row for native hit, strong and exact
// bitsets. Cache one triple per spelling across preset projections.
function putMasks(words, at, meta) {
  if (!meta) return;
  words[at]=meta.score;
  words[at+1]=meta.diagFactor;
  words[at+2]=meta.effectiveScore;
}
function nameMatch(iv, nameHit, propHit, strength) {
  return {
    primaryNameHit:nameHit || propHit || null,
    primaryName:!nameHit && propHit ? iv.property.name : iv.name || '',
    matchedVia:nameHit ? 'ivar' : propHit ? 'property' : null,
    tier:strength ? 'vocab' : null, vocabStrength:[null,'weak','strong','exact'][strength],
    exactTier:null, isPluralMatch:false, askedByName:false, askedBySpelling:false, askedByNormalized:false,
    askedBySequence:false, askedByWords:false,
  };
}

// REG-AUTO-CLASS-JOIN (tests/wasm-auto-rank.test.mjs). Class names
// are opaque JS strings. Use dictionary tokens on the wire, then let the
// engine join duplicate map rows in encounter order, including null hits.
function categoryRows(names, entries) {
  const rows=Array.isArray(entries) ? entries : Array.from(entries);
  if (!rows.length || !names.length) return [];
  const keys=new Map();
  const ids=new Uint32Array(2+rows.length+names.length);
  function token(name) {
    if (!keys.has(name)) keys.set(name,keys.size);
    return keys.get(name);
  }
  ids[0]=rows.length;
  for(let i=0;i<rows.length;++i) ids[2+i]=token(rows[i].name);
  for(let i=0;i<names.length;++i) ids[2+rows.length+i]=token(names[i]);
  ids[1]=keys.size;
  const bytes=ids.byteLength+4*keys.size;
  if(bytes>8*1024*1024) autoWasmRequired('auto_rank_categories','size');
  const order=requireAutoBatch('auto_rank_categories','hex_auto_rank_class_refs',bytes,(run,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,bytes/4);
    data.set(ids);
    if(run(ptr,bytes,names.length|0x40000000)!==names.length) return null;
    return data.slice(0,names.length);
  });
  return Array.from(order,i=>rows[i-1]);
}

// REG-AUTO-FIELD-COLUMNS (tests/wasm-auto-rank.test.mjs). Cache only the
// immutable dictionary and masks by spelling. Always serialize the current
// class layout, identity, selectors, presence bits and property links in
// one pass. No comparison against an earlier object graph is required.
function prepareColumns(classes, begin, end, lookup, ni, nm, canonical, adapted) {
  let cache=columnCache.get(lookup.investigation);
  if (!cache) {
    cache={batches:new Map(),bytes:0};
    columnCache.set(lookup.investigation,cache);
  }
  const saved=cache.batches.get(begin);
  const methodStart=(end-begin)*10+ni*7;
  const columns=methodStart+nm*3;
  if (columns>2097152) autoWasmRequired('auto_rank_fields','size');
  const words=new Uint32Array(columns);
  function pack(dict) {
    let methodAt=methodStart, ivAt=(end-begin)*10;
    for (let i=begin;i<end;++i) {
      const {methods,ivars}=classes[i];
      words[(i-begin)*10]=ivars?.length || 0;
      words[(i-begin)*10+1]=methods?.length || 0;
      for (const m of methods || []) {
        const entry=dict.pool.get(m.sel || '');
        if (!entry || entry.selector===undefined) return false;
        words[methodAt++]=entry.id;
        words[methodAt++]=+(m.addr!=null);
        words[methodAt++]=entry.selector;
      }
      for (const iv of ivars || []) {
        const p=iv.property;
        const name=dict.pool.get(iv.name || ''), prop=p ? dict.pool.get(p.name || '') : dict.empty;
        const get=p?.getter ? dict.pool.get(p.getter) : dict.empty;
        const set=p?.setter ? dict.pool.get(p.setter) : dict.empty;
        if (!name?.member || !prop?.member || !get || !set) return false;
        words[ivAt]=memberSource(iv.source) | +canonical(iv,classes[i]) << 2 | +adapted.has(iv) << 3 | +!!iv.anonymous << 5;
        words[ivAt+1]=typeCode(iv.type);
        words[ivAt+2]=name.id;
        words[ivAt+3]=prop.id;
        words[ivAt+4]=get.id;
        words[ivAt+5]=set.id;
        ivAt+=7;
      }
    }
    return true;
  }
  if (saved && words.byteLength+saved.wire.byteLength<=8388608 && pack(saved)) {
    return {...saved,words};
  }
  const pool=new Map(), offsets=[0], selectors=new Set(), members=new Set(['']), accessors=new Set();
  function intern(value) {
    if (!value) value='';
    if (pool.has(value)) return;
    pool.set(value,{id:pool.size});
    offsets.push(offsets.at(-1)+value.length);
  }
  for (let i=begin;i<end;++i) {
    for (const m of classes[i].methods || []) {
      selectors.add(m.sel || '');
    }
    for (const iv of classes[i].ivars || []) {
      const p=iv.property;
      if (p?.getter) accessors.add(p.getter);
      if (p?.setter) accessors.add(p.setter);
      members.add(iv.name || '');
      if (p) members.add(p.name || '');
    }
  }
  // REG-AUTO-MEMBER-POOL. Member IDs are contiguous and start at one,
  // with zero reserved for the empty string and no associated mask.
  for (const name of members) intern(name);
  for (const name of selectors) intern(name);
  for (const name of accessors) intern(name);
  const maskCount=members.size-1;
  const bytes=(offsets.length+3*maskCount)*4+offsets.at(-1)*2;
  if (!Number.isSafeInteger(bytes) || bytes+words.byteLength>8388608) autoWasmRequired('auto_rank_fields','size');
  lookup.preload([],selectors,members);
  const wire=new Uint8Array(bytes);
  const table=new Uint32Array(wire.buffer,0,offsets.length+3*maskCount);
  const chars=new Uint16Array(wire.buffer,table.byteLength);
  table.set(offsets);
  table[0]=maskCount;
  for (const [text,entry] of pool) {
    for (let i=0;i<text.length;++i) chars[offsets[entry.id]+i]=text.charCodeAt(i);
    if(selectors.has(text)) entry.selector=lookup.selectorMask(text);
    if(members.has(text)) {
      entry.member=true;
      if (entry.id) putMasks(table,offsets.length+3*(entry.id-1),lookup.fieldMasks(text));
    }
  }
  const batch={wire,pool,empty:pool.get('')};
  if (!pack(batch)) autoWasmRequired('auto_rank_fields','unstable_metadata');
  if (saved) {
    cache.bytes-=saved.wire.byteLength;
    cache.batches.delete(begin);
  }
  if (cache.bytes+bytes<=8388608) {
    cache.batches.set(begin,batch);
    cache.bytes+=bytes;
  }
  return {...batch,words};
}

// Stream classes in complete groups so explicit property selectors, inferred
// accessors and sibling counts always see the same owner.
export function autoFieldCandidates(goal, fields, lookup, categoryEntries, categoryList, classHits, canonical, adapted) {
  if (!lookup.investigation || !(lookup.column>0 && lookup.column<=31)) {
    autoWasmRequired('auto_rank_fields','preset');
  }
  const classes = Array.from(fields.classes.values());
  const names = classes.map(cls => cls.name || '');
  const categoriesByClass=categoryRows(names,categoryEntries);
  lookup.preload(names, [], []);
  const vendors = vendorsOf(fields, {autoWasm:true});
  let cache = vendorCache.get(fields);
  if (!cache) {
    cache = new Map();
    vendorCache.set(fields, cache);
  }
  const missing = [...new Set(names.filter(name => !cache.has(name)))];
  const hits = autoVendorBatch(missing,vendors);
  missing.forEach((name,i) => cache.set(name,hits[i]));
  const flags = goalFlags(goal, null, presetScopeLexicon.values.has(goal.id));
  const categories = categoryList.reduce((bits,v) => bits | category(v), 0);
  let universe = 0;
  const raw = [];
  for (let begin = 0; begin < classes.length;) {
    let end = begin, ni = 0, nm = 0;
    while (end < classes.length && ni+nm < 16000 && end - begin < 1024) {
      const cls = classes[end++];
      ni+=cls.ivars?.length || 0;
      nm+=cls.methods?.length || 0;
    }
    const {wire,words,pool}=prepareColumns(classes,begin,end,lookup,ni,nm,canonical,adapted);
    const groupSize=(end-begin)*10;
    for (let ci = begin; ci < end; ++ci) {
      const cls = classes[ci], name = names[ci], group=(ci-begin)*10;
      words[group+2]=memberSource(cls.source) | +(!!cls.classIdentity && cls.classIdentity.kind!=='named')<<6;
      words[group+3]=encodeVendor(cache.get(name));
      words[group+4]=category(categoriesByClass[ci]?.category);
      words[group+5]=+!!lookup.text(name);
    }
    const bytes=words.byteLength+wire.byteLength, column=lookup.column, want=lookup.want;
    const data = requireAutoBatch('auto_rank_fields','hex_auto_rank_fields',bytes,(run,buffer,ptr) => {
      new Uint8Array(buffer,ptr+words.byteLength,wire.byteLength).set(wire);
      const io=new Uint32Array(buffer,ptr,words.length);
      io.set(words);
      const result=run(ptr,bytes,end-begin,ni,nm,pool.size,flags | 0xc00000 | column<<24,want,categories);
      if (result<0 || (result&255)!==(192|column) || (result>>>8)>ni) return null;
      return io.slice(0,groupSize+(result>>>8)*7);
    });
    universe += ni;
    let previous=-1, ctx;
    for (let pos=groupSize;pos<data.length;pos+=7) {
      const ci=data[pos], i=data[pos+1], group=ci*10, cls=classes[begin+ci], iv=cls.ivars[i];
      if (previous!==ci) {
        const name=names[begin+ci], info=cls.source==='cxx' ? null : categoriesByClass[begin+ci] || null;
        ctx={info,category:info?.category || null,categoryHit:!!data[group+9],
          nameHit:data[group+5] ? lookup.text(name) : null,siblings:data[group+6],selectors:data[group+7],
          strings:cls.source==='cxx' ? 0 : classHits.get(name) || 0,vendor:cache.get(name),
          vendorConflict:!!data[group+8],peripheralPurposeScope:!!(lookup.scope(name)&32)};
        previous=ci;
      }
      const output = data[pos+2];
      const cxx = !!(output&2), swift = !!(output&8);
      const source = output&6 ? 'cxx' : swift ? 'swift' : 'objc';
      const nameHit = output&16 ? lookup.field(iv.name) : null, propHit = output&32 ? lookup.field(iv.property.name) : null;
      const key = cxx ? iv.key : source === 'objc' ? cls.name+'#'+iv.offset+'#'+iv.name
        : iv.key || source+':'+cls.name+'#'+(iv.offset ?? i)+'#'+iv.name;
      const accessors = {getter:cls.methods?.[data[pos+5]-1] || null, setter:cls.methods?.[data[pos+6]-1] || null};
      raw.push({key,source,cls,iv,cxx,swift,nameHit,propHit,
        nameMatch:nameMatch(iv,nameHit,propHit,data[pos+4]), fit:fits[data[pos+3]],ctx,accessors,
        ...lookup.describe(iv.name)});
    }
    begin=end;
  }
  return {fields,universe,raw};
}
