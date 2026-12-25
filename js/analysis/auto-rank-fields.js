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
// bitsets. Retain those columns in the template across preset projections.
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

// REG-AUTO-FIELD-COLUMNS (tests/wasm-auto-rank.test.mjs). Only the UTF-16
// pool, lexical match columns, definition bits and string IDs are reusable. A
// selector can change in place between goals, including losing its address.
// Compare the actual serialized inputs and read every other fact afresh.
function sameColumns(batch, classes, begin, end) {
  if (!batch || batch.end !== end) return false;
  const {words, texts, methodStart} = batch;
  let ivAt=(end-begin)*10, methodAt=methodStart;
  for (let i=begin; i<end; ++i) {
    const {methods,ivars}=classes[i];
    const at=(i-begin)*10;
    if ((ivars?.length || 0)!==words[at] || (methods?.length || 0)!==words[at+1]) return false;
    for (const m of methods || []) {
      if ((m.sel || '')!==texts[words[methodAt]] || +(m.addr!=null)!==words[methodAt+1]) return false;
      methodAt+=3;
    }
    for (const iv of ivars || []) {
      const p=iv.property;
      if ((iv.name || '')!==texts[words[ivAt+2]] || (p?.name || '')!==texts[words[ivAt+3]] ||
          (p?.getter || '')!==texts[words[ivAt+4]] || (p?.setter || '')!==texts[words[ivAt+5]]) return false;
      ivAt+=13;
    }
  }
  return true;
}

function prepareColumns(classes, begin, end, lookup) {
  let cache=columnCache.get(lookup.investigation);
  if (!cache) {
    cache={batches:new Map(),bytes:0};
    columnCache.set(lookup.investigation,cache);
  }
  const saved=cache.batches.get(begin);
  if (sameColumns(saved,classes,begin,end)) return saved;
  const pool=new Map(), offsets=[0], selectors=new Set(), members=new Set();
  function intern(value) {
    if (!value) value='';
    if (pool.has(value)) return;
    pool.set(value,pool.size);
    offsets.push(offsets.at(-1)+value.length);
  }
  intern('');
  let ni=0, nm=0;
  for (let i=begin;i<end;++i) {
    for (const m of classes[i].methods || []) {
      ++nm;
      intern(m.sel);
      selectors.add(m.sel);
    }
    for (const iv of classes[i].ivars || []) {
      ++ni;
      const p=iv.property;
      intern(iv.name); intern(p?.name); intern(p?.getter); intern(p?.setter);
      members.add(iv.name);
      if (p) members.add(p.name);
    }
  }
  const methodStart=(end-begin)*10+ni*13, columns=methodStart+nm*3+offsets.length;
  const bytes=columns*4+offsets.at(-1)*2;
  if (!Number.isSafeInteger(bytes) || bytes>8*1024*1024) autoWasmRequired('auto_rank_fields','size');
  lookup.preload([],selectors,members);
  const wire=new Uint8Array(bytes), words=new Uint32Array(wire.buffer,0,columns);
  const chars=new Uint16Array(wire.buffer,columns*4);
  const texts=Array.from(pool.keys());
  for (const [text,id] of pool) for (let i=0;i<text.length;++i) chars[offsets[id]+i]=text.charCodeAt(i);
  words.set(offsets,columns-offsets.length);
  let methodAt=methodStart, ivAt=(end-begin)*10;
  for (let i=begin;i<end;++i) {
    const {methods,ivars}=classes[i];
    words[(i-begin)*10]=ivars?.length || 0;
    words[(i-begin)*10+1]=methods?.length || 0;
    for (const m of methods || []) {
      words[methodAt++]=pool.get(m.sel || '');
      words[methodAt++]=+(m.addr!=null);
      words[methodAt++]=lookup.selectorMask(m.sel);
    }
    for (const iv of ivars || []) {
      const p=iv.property;
      words[ivAt+2]=pool.get(iv.name || '');
      words[ivAt+3]=pool.get(p?.name || '');
      words[ivAt+4]=pool.get(p?.getter || '');
      words[ivAt+5]=pool.get(p?.setter || '');
      putMasks(words,ivAt+6,lookup.fieldMasks(iv.name));
      putMasks(words,ivAt+9,lookup.fieldMasks(p?.name));
      ivAt+=13;
    }
  }
  const batch={wire,words,methodStart,texts,end,ni,nm};
  if (saved) {
    cache.bytes-=saved.wire.byteLength;
    cache.batches.delete(begin);
  }
  if (cache.bytes+bytes<=8*1024*1024) {
    cache.batches.set(begin,batch);
    cache.bytes+=bytes;
  }
  return batch;
}

// Stream classes in complete groups so explicit property selectors, inferred
// accessors and sibling counts always see the same owner.
export function autoFieldCandidates(goal, fields, lookup, categoryOf, categoryList, classHits, canonical, adapted) {
  if (!lookup.investigation || !(lookup.column>0 && lookup.column<=31)) {
    autoWasmRequired('auto_rank_fields','preset');
  }
  const classes = Array.from(fields.classes.values());
  const names = classes.map(cls => cls.name || '');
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
    let end = begin, size = 0;
    while (end < classes.length && size < 16000 && end - begin < 1024) {
      const cls = classes[end++];
      size += (cls.ivars?.length || 0) + (cls.methods?.length || 0);
    }
    const {wire,words:template,methodStart,texts,ni,nm}=prepareColumns(classes,begin,end,lookup);
    // Keep mutable per-goal values out of the shared template, even when
    // getters trigger a nested lookup during materialization.
    const words=template.slice(0,methodStart);
    const groupSize=(end-begin)*10;
    let at=groupSize;
    for (let ci = begin; ci < end; ++ci) {
      const cls = classes[ci], name = names[ci], group=(ci-begin)*10;
      words[group+2]=memberSource(cls.source) | +(!!cls.classIdentity && cls.classIdentity.kind!=='named')<<6;
      words[group+3]=encodeVendor(cache.get(name));
      words[group+4]=category(categoryOf.get(name)?.category);
      words[group+5]=+!!lookup.text(name);
      for (const iv of cls.ivars || []) {
        words[at]=memberSource(iv.source) | +canonical(iv,cls) << 2 | +adapted.has(iv) << 3 | +!!iv.anonymous << 5;
        words[at+1]=typeCode(iv.type);
        at+=13;
      }
    }
    const bytes=wire.byteLength, column=lookup.column, want=lookup.want;
    const data = requireAutoBatch('auto_rank_fields','hex_auto_rank_fields',bytes,(run,buffer,ptr) => {
      new Uint8Array(buffer,ptr+words.byteLength,bytes-words.byteLength).set(wire.subarray(words.byteLength));
      const io=new Uint32Array(buffer,ptr,methodStart);
      io.set(words);
      const result=run(ptr,bytes,end-begin,ni,nm,texts.length,flags | 0x800000 | column<<24,want,categories);
      if (result<0 || (result&255)!==(128|column) || (result>>>8)>ni) return null;
      return io.slice(0,groupSize+(result>>>8)*13);
    });
    universe += ni;
    let previous=-1, ctx;
    for (let pos=groupSize;pos<data.length;pos+=13) {
      const ci=data[pos], i=data[pos+1], group=ci*10, cls=classes[begin+ci], iv=cls.ivars[i];
      if (previous!==ci) {
        const name=names[begin+ci], info=cls.source==='cxx' ? null : categoryOf.get(name) || null;
        ctx={info,category:info?.category || null,categoryHit:!!data[group+9],
          nameHit:data[group+5] ? lookup.text(name) : null,siblings:data[group+6],selectors:data[group+7],
          strings:cls.source==='cxx' ? 0 : classHits.get(name) || 0,vendor:cache.get(name),
          vendorConflict:!!data[group+8],peripheralPurposeScope:!!(lookup.scope(name)&32)};
        previous=ci;
      }
      const output = data[pos+8];
      const cxx = !!(output&2), swift = !!(output&8);
      const source = output&6 ? 'cxx' : swift ? 'swift' : 'objc';
      const nameHit = output&16 ? lookup.field(iv.name) : null, propHit = output&32 ? lookup.field(iv.property.name) : null;
      const key = cxx ? iv.key : source === 'objc' ? cls.name+'#'+iv.offset+'#'+iv.name
        : iv.key || source+':'+cls.name+'#'+(iv.offset ?? i)+'#'+iv.name;
      const accessors = {getter:cls.methods?.[data[pos+11]-1] || null, setter:cls.methods?.[data[pos+12]-1] || null};
      raw.push({key,source,cls,iv,cxx,swift,nameHit,propHit,
        nameMatch:nameMatch(iv,nameHit,propHit,data[pos+10]), fit:fits[data[pos+9]],ctx,accessors,
        ...lookup.describe(iv.name)});
    }
    begin=end;
  }
  return {fields,universe,raw};
}
