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
function cacheFor(map, key, make) {
  if (!map.has(key)) map.set(key,new make());
  return map.get(key);
}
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
function categoryRows(names, rows) {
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

// REG-AUTO-OWNER-MASKS (tests/wasm-auto-rank.test.mjs). The union depends
// only on owner/member spellings and canonical membership. Revalidate these
// across awaits. Read types, source flags, categories and links from the
// current objects when projecting a goal, even after a same-sized edit.
const investigations=new WeakMap();
function sameOwners(index,classes,canonical) {
  if (!index || index.names.length!==classes.length) return false;
  let k=0;
  for (let i=0;i<classes.length;++i) {
    const cls=classes[i], ivars=cls.ivars;
    if ((cls.name || '')!==index.names[i] || (ivars?.length || 0)!==index.counts[i]) return false;
    for (let j=0;j<index.counts[i];++j,++k) {
      const iv=ivars[j];
      if (index.members[2*k]!==iv.name || index.members[2*k+1]!==iv.property?.name ||
          index.canonical[k]!==+canonical(iv,cls)) return false;
    }
  }
  return true;
}

function ownerIndex(classes,lookup,canonical,previous) {
  if (sameOwners(previous,classes,canonical)) return previous;
  const names=classes.map(cls=>cls.name || '');
  const counts=new Uint32Array(classes.length);
  const members=[], isCanonical=[], pages=[];
  lookup.preload(names,[],[],false);
  for (let begin=0;begin<classes.length;) {
    const first=isCanonical.length;
    let end=begin;
    while (end<classes.length && end-begin<65536) {
      const cls=classes[end], count=cls.ivars?.length || 0;
      if (!Number.isSafeInteger(count) || count<0 || count>140000) autoWasmRequired('auto_rank_fields','size');
      if (isCanonical.length-first+count>140000) break;
      counts[end++]=count;
      for (const iv of cls.ivars || []) {
        members.push(iv.name,iv.property?.name);
        isCanonical.push(+canonical(iv,cls));
      }
    }
    const nc=end-begin, ni=isCanonical.length-first;
    lookup.preload([],[],first ? members.slice(2*first) : members);
    const words=new Uint32Array(2*nc+3*ni);
    for (let i=begin;i<end;++i) {
      words[2*(i-begin)]=counts[i];
      words[2*(i-begin)+1]=lookup.classMask(names[i]);
    }
    for (let i=first, at=2*nc;i<first+ni;++i,at+=3) {
      words[at]=isCanonical[i];
      if (members[2*i]) words[at+1]=lookup.fieldMasks(members[2*i])?.score || 0;
      if (members[2*i+1]) words[at+2]=lookup.fieldMasks(members[2*i+1])?.score || 0;
    }
    const bytes=words.byteLength;
    const owners=requireAutoBatch('auto_rank_field_index','hex_auto_rank_fields',bytes,(run,buffer,ptr)=>{
      const data=new Uint32Array(buffer,ptr,words.length);
      data.set(words);
      if (run(ptr,bytes,nc,ni,0,0,0xa0000001,0,0)!==nc) return null;
      return data.slice(0,2*nc);
    });
    pages.push({begin,owners});
    begin=end;
  }
  return {names,counts,members,canonical:Uint8Array.from(isCanonical),pages,universe:isCanonical.length,
    methods:new WeakMap(),map:null};
}

function mapCategories(index,entries) {
  const rows=Array.isArray(entries) ? entries : Array.from(entries);
  const last=index.map;
  if (last && last.rows.length===rows.length && rows.every((row,i)=>
    last.rows[i]===row && last.names[i]===row.name && last.categories[i]===row.category)) return last.joined;
  const joined=categoryRows(index.names,rows);
  for (const {begin,owners} of index.pages) {
    for(let i=0;i<owners.length/2;++i) owners[2*i+1]=category(joined[begin+i]?.category);
  }
  index.map={rows:rows.slice(),names:rows.map(row=>row.name),categories:rows.map(row=>row.category),joined};
  return joined;
}

function projectOwners(index,column,categories) {
  const order=[];
  for (const {begin,owners} of index.pages) {
    const count=owners.length/2, bytes=owners.byteLength;
    const rows=requireAutoBatch('auto_rank_fields','hex_auto_rank_fields',bytes,(run,buffer,ptr)=>{
      const data=new Uint32Array(buffer,ptr,owners.length);
      data.set(owners);
      const kept=run(ptr,bytes,count,0,0,0,0xa0000002,column,categories);
      if(kept<0 || kept>count) return null;
      return data.slice(0,kept);
    });
    for (const i of rows) order.push(begin+i);
  }
  return order;
}

// REG-AUTO-SPARSE-METHODS (tests/wasm-auto-rank.test.mjs). Snapshot only
// member attributes and immutable vocabulary masks. The engine determines
// which owners need method input. Re-read mutable links for each request.
function memberColumns(classes,begin,end,ni,lookup,canonical,adapted) {
  if (!Number.isSafeInteger(ni) || ni<0 || ni>140000) autoWasmRequired('auto_rank_fields','size');
  const words=new Uint32Array((end-begin)*2+ni*7);
  let at=(end-begin)*2, observed=0;
  function masks(row,flag,meta) {
    if (!meta) return;
    const {score,diagFactor,effectiveScore}=meta;
    if (score) {
      words[row]|=flag;
      words[at++]=score;
      words[at++]=diagFactor;
      words[at++]=effectiveScore;
    }
  }
  for(let i=begin;i<end;++i) {
    const cls=classes[i];
    words[(i-begin)*2]=cls.ivars?.length || 0;
    for(const iv of cls.ivars || []) {
      if (++observed>ni) autoWasmRequired('auto_rank_fields','count');
      const row=at++;
      words[row]=memberSource(iv.source) | +canonical(iv,cls)<<2 | +adapted.has(iv)<<3 |
        +!!iv.anonymous<<5 | typeCode(iv.type)<<8;
      masks(row,0x4000,lookup.fieldMasks(iv.name));
      masks(row,0x8000,lookup.fieldMasks(iv.property?.name));
    }
  }
  if (observed!==ni) autoWasmRequired('auto_rank_fields','count');
  return words.subarray(0,at);
}

// REG-AUTO-ACCESSOR-COLUMNS (tests/wasm-auto-rank.test.mjs). A selector
// at index 120 can be an explicit getter, but does not count as evidence.
// Cache native positions only while selector order, address presence and
// both explicit and inferred accessor spellings agree. Rebind actual method
// objects at projection time (including replacements at the same position).
function sameMethods(saved,methods) {
  if (!saved || saved.selectors.length!==methods.length) return false;
  for (let j=0;j<methods.length;++j) {
    const m=methods[j];
    if (saved.selectors[j]!==m.sel || saved.defined[j]!==+(m.addr!=null)) return false;
  }
  return true;
}
function accessorColumns(classes,begin,links,lookup,cache) {
  const total=links.length/3, result=new Uint32Array(3*total);
  const counts=[], fields=[], methods=[], pending=[], groups=[];
  const pool=new Map([['',0]]), selectors=[], offsets=[0,0];
  function intern(text) {
    if (!text) return 0;
    const known=pool.get(text);
    if (known!==undefined) return known;
    offsets.push(offsets[pool.size]+text.length);
    pool.set(text,pool.size);
    return pool.size-1;
  }
  const column=lookup.column;
  for(let i=0;i<total;) {
    const cls=classes[begin+(links[3*i]&1023)], group=links[3*i]>>>10;
    if (!cls || !group || group>total-i) autoWasmRequired('auto_rank_accessors','group');
    const methodsOfClass=cls.methods || [];
    const list=Array.isArray(methodsOfClass) ? methodsOfClass : Array.from(methodsOfClass);
    let saved=cache.get(cls);
    if (!sameMethods(saved,list)) {
      if (list.length>500000) autoWasmRequired('auto_rank_accessors','size');
      saved={selectors:new Array(list.length),defined:new Uint8Array(list.length),rows:[]};
      for (let j=0;j<list.length;++j) {
        saved.selectors[j]=list[j].sel;
        saved.defined[j]=+(list[j].addr!=null);
      }
    }
    const first=i, start=pending.length;
    for(;i<first+group;++i) {
      const slot=links[3*i+1]&0x3ffff, iv=cls.ivars[slot], p=iv.property;
      const row=saved.rows[slot];
      if (row && row.name===iv.name && row.prop===p?.name && row.get===p?.getter && row.set===p?.setter) {
        result[3*first]=saved.hits[column-1];
        result[3*i+1]=row.getter;
        result[3*i+2]=row.setter;
      } else {
        const name=iv.name, prop=p?.name, get=p?.getter, set=p?.setter;
        fields.push(intern(name),intern(prop),intern(get),intern(set));
        pending.push({i,slot,saved,name,prop,get,set});
      }
    }
    if (pending.length===start) continue;
    groups.push({cls,saved,first,start});
    counts.push(pending.length-start,list.length);
    for(let j=0;j<list.length;++j) {
      const text=saved.selectors[j] || '';
      selectors.push(text);
      methods.push(2*intern(text)+saved.defined[j],0);
    }
  }
  const ni=pending.length;
  if (!ni) return result;
  const start=counts.length+fields.length+3*selectors.length+offsets.length;
  const size=4*start+2*offsets.at(-1);
  if(!Number.isSafeInteger(size) || size>8388608) autoWasmRequired('auto_rank_accessors','size');
  // An otherwise valid full-size packet may lack room for all 32 counters.
  // Keep the one-column native operation for that case, without caching it.
  const prefix=size+groups.length*32<=8388608 ? groups.length*32 : 0;
  const bytes=size+prefix;
  lookup.preload([],selectors,[]);
  for(let i=0;i<selectors.length;++i) methods[2*i+1]=lookup.selectorMask(selectors[i]);
  const chars=new Uint16Array(offsets.at(-1));
  for(const [text,id] of pool) {
    for(let j=0;j<text.length;++j) chars[offsets[id]+j]=text.charCodeAt(j);
  }
  const {hits,rows}=requireAutoBatch('auto_rank_accessors','hex_auto_rank_fields',bytes,(run,buffer,ptr)=>{
    const data=new Uint32Array(buffer,ptr+prefix,start);
    data.set(counts);
    data.set(fields,counts.length);
    data.set(methods,counts.length+fields.length+selectors.length);
    data.set(offsets,start-offsets.length);
    new Uint16Array(buffer,ptr+prefix+start*4,chars.length).set(chars);
    if(run(ptr,bytes,groups.length,ni,selectors.length,pool.size,0xa0000004,prefix ? 0 : column,0)!==ni) return null;
    return {hits:new Uint8Array(buffer,ptr,prefix).slice(),rows:data.slice(counts.length,counts.length+3*ni)};
  });
  for(let j=0;j<groups.length;++j) {
    const {cls,saved,first,start}=groups[j];
    if (prefix) {
      saved.hits=hits.subarray(j*32,j*32+32);
      cache.set(cls,saved);
    }
    result[3*first]=prefix ? saved.hits[column-1] : rows[3*start];
  }
  for(let j=0;j<ni;++j) {
    const {i,slot,saved,name,prop,get,set}=pending[j];
    const getter=result[3*i+1]=rows[3*j+1], setter=result[3*i+2]=rows[3*j+2];
    if (prefix) saved.rows[slot]={name,prop,get,set,getter,setter};
  }
  return result;
}

// Stream classes in complete groups so explicit property selectors, inferred
// accessors and sibling counts always see the same owner.
export function autoFieldCandidates(goal, fields, lookup, categoryEntries, categoryList, classHits, canonical, adapted) {
  if (!lookup.investigation || !(lookup.column>0 && lookup.column<=31)) {
    autoWasmRequired('auto_rank_fields','preset');
  }
  const all=Array.from(fields.classes.values());
  const indexes=cacheFor(investigations,lookup.investigation,WeakMap);
  const index=ownerIndex(all,lookup,canonical,indexes.get(fields));
  indexes.set(fields,index);
  const categoriesByClass=mapCategories(index,categoryEntries);
  const categories=categoryList.reduce((bits,v)=>bits | category(v),0);
  const order=projectOwners(index,lookup.column,categories);
  const classes=order.map(i=>all[i]);
  const names=order.map(i=>index.names[i]);
  // REG-OWNER-COLUMNS (tests/wasm-auto-rank.test.mjs). A same-size
  // category edit can expose a previously unseen owner. Warm the exact
  // projected names in the current investigation before reading scope.
  lookup.preloadScopes?.(names);
  const vendors = vendorsOf(fields, {autoWasm:true});
  // REG-AUTO-VENDOR-EDIT. Reuse only hits from the same native training result.
  const cache=cacheFor(vendorCache,vendors,Map);
  const missing = [...new Set(names.filter(name => !cache.has(name)))];
  const hits = autoVendorBatch(missing,vendors);
  missing.forEach((name,i) => cache.set(name,hits[i]));
  const flags = goalFlags(goal, null, presetScopeLexicon.values.has(goal.id));
  const universe=index.universe;
  const raw = [];
  for (let begin = 0; begin < classes.length;) {
    let end = begin, ni = 0, nm = 0;
    while (end < classes.length && ni+nm < 16000 && end - begin < 1024) {
      const cls=classes[end], count=cls.ivars?.length || 0;
      if (end>begin && ni+count>140000) break;
      ++end;
      ni+=count;
      nm+=cls.methods?.length || 0;
    }
    const words=memberColumns(classes,begin,end,ni,lookup,canonical,adapted);
    const nc=end-begin;
    for (let ci=begin;ci<end;++ci) {
      const cls=classes[ci], name=names[ci];
      words[2*(ci-begin)+1]=memberSource(cls.source) | +(!!cls.classIdentity && cls.classIdentity.kind!=='named')<<6 |
        encodeVendor(cache.get(name), flags)<<8 | category(categoriesByClass[order[ci]]?.category)<<12 | +!!lookup.text(name)<<23;
    }
    // REG-FIELD-LINKS. Empty vocabulary triples do not cross the bridge.
    // The engine expands into the existing allocation, then compacts hits.
    const size=10*nc+7*ni, masks=(words.length-2*nc-ni)/3, column=lookup.column, want=lookup.want;
    const data=requireAutoBatch('auto_rank_members','hex_auto_rank_fields',4*size,(run,buffer,ptr)=>{
      const io=new Uint32Array(buffer,ptr,size);
      io.set(words,size-words.length);
      const result=run(ptr,4*size,nc,ni,masks,0,flags | 0xc0c00000 | column<<24,want,categories);
      if (result<0 || (result&255)!==(224|column) || (result>>>8)>ni) return null;
      return io.slice(0,3*(result>>>8));
    });
    const methods=data.length ? accessorColumns(classes,begin,data,lookup,index.methods) : null;
    let previous=-1, ctx;
    for (let pos=0;pos<data.length;pos+=3) {
      const ci=data[pos]&1023, i=data[pos+1]&0x3ffff, output=data[pos+1]>>>18, cls=classes[begin+ci], iv=cls.ivars[i];
      if (previous!==ci) {
        const name=names[begin+ci], info=cls.source==='cxx' ? null : categoriesByClass[order[begin+ci]] || null;
        ctx={info,category:info?.category || null,categoryHit:!!(output&256),
          nameHit:output&64 ? lookup.text(name) : null,siblings:data[pos+2],selectors:methods[pos],
          strings:cls.source==='cxx' ? 0 : classHits.get(name) || 0,vendor:cache.get(name),
          vendorConflict:!!(output&128),peripheralPurposeScope:!!(lookup.scope(name)&32)};
        previous=ci;
      }
      const cxx = !!(output&2), swift = !!(output&8);
      const source = output&6 ? 'cxx' : swift ? 'swift' : 'objc';
      const nameHit = output&16 ? lookup.field(iv.name) : null, propHit = output&32 ? lookup.field(iv.property.name) : null;
      const key = cxx ? iv.key : source === 'objc' ? cls.name+'#'+iv.offset+'#'+iv.name
        : iv.key || source+':'+cls.name+'#'+(iv.offset ?? i)+'#'+iv.name;
      const accessors = {getter:cls.methods?.[methods[pos+1]-1] || null, setter:cls.methods?.[methods[pos+2]-1] || null};
      raw.push({key,source,cls,iv,cxx,swift,nameHit,propHit,
        nameMatch:nameMatch(iv,nameHit,propHit,output>>>11), fit:fits[(output>>>9)&3],ctx,accessors,
        ...lookup.describe(iv.name)});
    }
    begin=end;
  }
  return {fields,universe,raw};
}
