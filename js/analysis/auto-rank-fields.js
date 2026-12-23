// @ts-check
import { autoVendorBatch, vendorsOf } from '../vendors.js';
import { presetScopeLexicon } from '../purpose-scope.js';
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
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

function memberSource(source) {
  return source === 'cxx' ? 1 : source === 'swift' ? 2 : source == null ? 16 : 0;
}
function hitCode(hit) {
  return hit ? (+hit.exact << 16) | Math.round(hit.score * 10000) : 0;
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

// Stream classes in complete groups so explicit property selectors, inferred
// accessors and sibling counts always see the same owner.
export function autoFieldCandidates(goal, fields, lookup, categoryOf, categoryList, classHits, canonical, adapted) {
  const classes = Array.from(fields.classes.values());
  const members = new Set(), selectors = new Set();
  for (const cls of classes) {
    for (const iv of cls.ivars || []) {
      members.add(iv.name);
      if (iv.property) members.add(iv.property.name);
    }
    for (const m of cls.methods || []) if (m.sel) selectors.add(m.sel);
  }
  const names = classes.map(cls => cls.name || '');
  lookup.preload(names, selectors, members);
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
    const pool = new Map(), offsets = [0];
    function stringId(value) {
      if (!value) value = '';
      if (!pool.has(value)) {
        pool.set(value,pool.size);
        offsets.push(offsets.at(-1) + value.length);
      }
      return pool.get(value);
    }
    stringId('');
    const groups = [], memberRows = [], methods = [], rows = [];
    for (let ci = begin; ci < end; ++ci) {
      const cls = classes[ci], name = names[ci];
      const info = cls.source === 'cxx' ? null : categoryOf.get(name) || null;
      const nameHit = cls.source === 'cxx' && cls.classIdentity && cls.classIdentity.kind !== 'named' ? null : lookup.text(name);
      const vendor = cache.get(name);
      const ctx = {info,category:info?.category || null,categoryHit:false,nameHit,siblings:0,selectors:0,
        strings:cls.source === 'cxx' ? 0 : classHits.get(name) || 0, vendor, vendorConflict:false,
        peripheralPurposeScope:!!(lookup.scope(name) & 32)};
      const ivars = cls.ivars || [], methodList = cls.methods || [];
      groups.push(ivars.length, methodList.length, memberSource(cls.source), encodeVendor(vendor),
        category(ctx.category), +!!nameHit, 0, 0, 0, 0);
      for (const m of methodList) methods.push(stringId(m.sel), +(m.addr != null), +!!lookup.name(m.sel));
      for (const [i,iv] of ivars.entries()) {
        const prop = iv.property, hit = lookup.field(iv.name), ph = prop ? lookup.field(prop.name) : null;
        const source = memberSource(iv.source) | +canonical(iv,cls) << 2 | +adapted.has(iv) << 3 | +!!iv.anonymous << 5;
        memberRows.push(source,typeCode(iv.type),stringId(iv.name),stringId(prop?.name),stringId(prop?.getter),stringId(prop?.setter),
          hitCode(hit),hitCode(ph),0,0,0,0,0);
        rows.push({iv,cls,ctx,hit,ph,i,ci:ci-begin});
      }
    }
    const columns = groups.length + memberRows.length + methods.length + offsets.length;
    const bytes = columns*4 + offsets.at(-1)*2;
    const data = requireAutoBatch('auto_rank_fields','hex_auto_rank_fields',bytes,(run,buffer,ptr) => {
      const words = new Uint32Array(buffer,ptr,columns);
      words.set(groups);
      words.set(memberRows,groups.length);
      words.set(methods,groups.length+memberRows.length);
      words.set(offsets,columns-offsets.length);
      const chars = new Uint16Array(buffer,ptr+columns*4,offsets.at(-1));
      for (const [text,id] of pool) for (let i=0;i<text.length;++i) chars[offsets[id]+i] = text.charCodeAt(i);
      if (run(ptr,bytes,groups.length/10,rows.length,methods.length/3,pool.size,flags,lookup.want,categories)) return null;
      return words.slice(0,groups.length+memberRows.length);
    });
    universe += rows.length;
    for (let j = 0; j < rows.length; ++j) {
      const {iv,cls,ctx,i,ci,hit,ph} = rows[j], pos = groups.length + j*13;
      const output = data[pos+8];
      if (!(output & 1)) continue;
      ctx.siblings=data[ci*10+6];
      ctx.selectors=data[ci*10+7];
      ctx.vendorConflict=!!data[ci*10+8];
      ctx.categoryHit=!!data[ci*10+9];
      const cxx = !!(output&2), swift = !!(output&8);
      const source = output&6 ? 'cxx' : swift ? 'swift' : 'objc';
      const nameHit = output&16 ? hit : null, propHit = output&32 ? ph : null;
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
