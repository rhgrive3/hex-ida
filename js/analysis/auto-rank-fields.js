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

// REG-AUTO-SPARSE-METHODS (tests/wasm-auto-rank.test.mjs). Snapshot only
// member attributes and immutable vocabulary masks. The engine determines
// which owners need method input. Re-read mutable links for each request.
function memberColumns(classes,begin,end,ni,lookup,canonical,adapted) {
  const length=(end-begin)*10+ni*7;
  if (ni>140000 || length>2097152) autoWasmRequired('auto_rank_fields','size');
  const words=new Uint32Array(length);
  const missing=[], slots=[];
  function put(at,text) {
    if (!text) return;
    const masks=lookup.fieldMasks(text);
    if (masks) putMasks(words,at,masks);
    else { missing.push(text); slots.push(at); }
  }
  let at=(end-begin)*10;
  for(let i=begin;i<end;++i) {
    const cls=classes[i];
    words[(i-begin)*10]=cls.ivars?.length || 0;
    for(const iv of cls.ivars || []) {
      words[at]=memberSource(iv.source) | +canonical(iv,cls)<<2 | +adapted.has(iv)<<3 |
        +!!iv.anonymous<<5 | typeCode(iv.type)<<8;
      put(at+1,iv.name);
      put(at+4,iv.property?.name);
      at+=7;
    }
  }
  if (missing.length) {
    lookup.preload([],[],missing);
    for(let i=0;i<missing.length;++i) putMasks(words,slots[i],lookup.fieldMasks(missing[i]));
  }
  return words;
}

// Selector names are opaque dictionary tokens, including the explicit
// property getter/setter spellings. Keep the complete owner together so
// the 120-selector evidence limit never truncates an accessor search.
function accessorColumns(classes,begin,links,lookup) {
  const ni=links.length/7;
  const counts=[], fields=new Uint32Array(4*ni), methods=[];
  const pool=new Map([['',0]]), selectors=[], offsets=[0,0];
  function intern(text) {
    if (!text) return 0;
    let id=pool.get(text);
    if (id===undefined) {
      id=pool.size;
      pool.set(text,id);
      offsets.push(offsets[id]+text.length);
    }
    return id;
  }
  for(let i=0;i<ni;) {
    const cls=classes[begin+links[7*i]], group=links[7*i+5];
    if (!cls || !group || group>ni-i) autoWasmRequired('auto_rank_accessors','group');
    counts.push(group,cls.methods?.length || 0);
    for(const m of cls.methods || []) {
      selectors.push(m.sel || '');
      methods.push(intern(selectors.at(-1)),+(m.addr!=null),0);
    }
    const end=i+group;
    for(;i<end;++i) {
      const iv=cls.ivars[links[7*i+1]], p=iv.property;
      fields[4*i]=intern(iv.name);
      fields[4*i+1]=intern(p?.name);
      fields[4*i+2]=intern(p?.getter);
      fields[4*i+3]=intern(p?.setter);
    }
  }
  const start=counts.length+fields.length+methods.length+offsets.length;
  const bytes=4*start+2*offsets.at(-1);
  if(!Number.isSafeInteger(bytes) || bytes>8388608) autoWasmRequired('auto_rank_accessors','size');
  lookup.preload([],selectors,[]);
  for(let i=0;i<selectors.length;++i) methods[3*i+2]=lookup.selectorMask(selectors[i]);
  const chars=new Uint16Array(offsets.at(-1));
  for(const [text,id] of pool) {
    for(let j=0;j<text.length;++j) chars[offsets[id]+j]=text.charCodeAt(j);
  }
  const column=lookup.column;
  return requireAutoBatch('auto_rank_accessors','hex_auto_rank_fields',bytes,(run,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr,start);
    data.set(counts);
    data.set(fields,counts.length);
    data.set(methods,counts.length+fields.length);
    data.set(offsets,start-offsets.length);
    new Uint16Array(buffer,ptr+start*4,chars.length).set(chars);
    if(run(ptr,bytes,counts.length/2,ni,selectors.length,pool.size,0x80000000|column<<24,0,0)!==ni) return null;
    return data.slice(counts.length,counts.length+3*ni);
  });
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
    const words=memberColumns(classes,begin,end,ni,lookup,canonical,adapted);
    const groupSize=(end-begin)*10;
    for (let ci = begin; ci < end; ++ci) {
      const cls = classes[ci], name = names[ci], group=(ci-begin)*10;
      words[group+2]=memberSource(cls.source) | +(!!cls.classIdentity && cls.classIdentity.kind!=='named')<<6;
      words[group+3]=encodeVendor(cache.get(name));
      words[group+4]=category(categoriesByClass[ci]?.category);
      words[group+5]=+!!lookup.text(name);
    }
    const bytes=words.byteLength, column=lookup.column, want=lookup.want;
    const data = requireAutoBatch('auto_rank_fields','hex_auto_rank_fields',bytes,(run,buffer,ptr) => {
      const io=new Uint32Array(buffer,ptr,words.length);
      io.set(words);
      const result=run(ptr,bytes,end-begin,ni,0,0,flags | 0x80c00000 | column<<24,want,categories);
      if (result<0 || (result&255)!==(192|column) || (result>>>8)>ni) return null;
      return io.slice(groupSize,groupSize+(result>>>8)*7);
    });
    universe += ni;
    const methods=data.length ? accessorColumns(classes,begin,data,lookup) : null;
    let previous=-1, ctx;
    for (let pos=0, mi=0;pos<data.length;pos+=7,mi+=3) {
      const ci=data[pos], i=data[pos+1], output=data[pos+2], cls=classes[begin+ci], iv=cls.ivars[i];
      if (previous!==ci) {
        const name=names[begin+ci], info=cls.source==='cxx' ? null : categoriesByClass[begin+ci] || null;
        ctx={info,category:info?.category || null,categoryHit:!!(output&256),
          nameHit:output&64 ? lookup.text(name) : null,siblings:data[pos+6],selectors:methods[mi],
          strings:cls.source==='cxx' ? 0 : classHits.get(name) || 0,vendor:cache.get(name),
          vendorConflict:!!(output&128),peripheralPurposeScope:!!(lookup.scope(name)&32)};
        previous=ci;
      }
      const cxx = !!(output&2), swift = !!(output&8);
      const source = output&6 ? 'cxx' : swift ? 'swift' : 'objc';
      const nameHit = output&16 ? lookup.field(iv.name) : null, propHit = output&32 ? lookup.field(iv.property.name) : null;
      const key = cxx ? iv.key : source === 'objc' ? cls.name+'#'+iv.offset+'#'+iv.name
        : iv.key || source+':'+cls.name+'#'+(iv.offset ?? i)+'#'+iv.name;
      const accessors = {getter:cls.methods?.[methods[mi+1]-1] || null, setter:cls.methods?.[methods[mi+2]-1] || null};
      raw.push({key,source,cls,iv,cxx,swift,nameHit,propHit,
        nameMatch:nameMatch(iv,nameHit,propHit,data[pos+4]), fit:fits[data[pos+3]],ctx,accessors,
        ...lookup.describe(iv.name)});
    }
    begin=end;
  }
  return {fields,universe,raw};
}
