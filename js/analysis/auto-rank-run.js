// @ts-check
import { networkCallers } from './network-callers.js';
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { bindAutoGoal, isAutoGoal } from '../goals.js';
import { sortedWords } from './auto-structure-wasm.js';
import { automaticWindows, referenceSpans } from './auto-rank-bounds.js';
import { automaticLookups } from './auto-rank-lookup.js';
import { rankVendorBatch } from '../vendors.js';
import { presetScopeLexicon } from '../purpose-scope.js';
import { scanLexicon } from './auto-rank-text.js';
import { PRESET_IDS, matchGoalsSteps } from './auto-rank-presets.js';
import { RUNTIME_GOAL, ASKED, KEEP_TIES, RESTORES, SEMANTIC_ORDER, goalFlags, identitySlots, late, makePick, pick, rankLinks, scoreMachine, stage, sortReasons } from './auto-rank-score.js';
import { increaseLeads, virtualUpdates } from './auto-operation-wasm.js';

const VENDOR_KIND = new Map([
  ['system', 1], ['ads', 2], ['crypto', 3], ['purchase', 4],
  ['analytics', 5], ['marketing', 5], ['support', 5], ['test', 5], ['stdlib', 5],
  ['library', 6], ['engine', 6], ['runtime', 6],
  ['media', 7], ['ui', 7],
]);
export function encodeVendor(value, goalBits = 0) {
  // #10244 (wasm-auto-rank): the four-bit wire format has no separate
  // stdlib slot. For explicit runtime requests use Library, whose WASM
  // conflict rule admits runtime code, and keep the confidence bit.
  if (value?.kind === 'stdlib' && (goalBits & RUNTIME_GOAL)) {
    return 6 | (value.confidence === 'low' ? 8 : 0);
  }
  return value ? (VENDOR_KIND.get(value.kind) ?? 6) | (value.confidence === 'low' ? 8 : 0) : 0;
}
function memo(fn) {
  const cache = new Map();
  return (key, ...args) => {
    if (!cache.has(key)) cache.set(key, fn(...args));
    return cache.get(key);
  };
}
function vendorLookup(learned, mode) {
  const cache = new Map([[null, null], [undefined, null], ['', null]]);
  function load(values) {
    const names = [...new Set(values)].filter(v => !cache.has(v));
    if (!names.length) return;
    const hits = rankVendorBatch(names, learned, mode);
    names.forEach((name,i) => cache.set(name, hits[i]));
  }
  return Object.assign(name => cache.get(name), { load });
}

// Snapshot host keys (including BigInts outside the engine address space)
// and pass whole owner groups. Do not cache a shallow-frozen container:
// nested arrays and entries are still caller-owned mutable input.
export function autoClassOwners(source, parseAddress) {
  if (!source || typeof source!=='object' || Array.isArray(source) || source instanceof Set) return null;
  const result=new Map();
  let rows=[], names=[], chars=0;
  function flush() {
    const n=rows.length, base=1+2*n, columns=base+4*names.length;
    if (!n) return;
    const bytes=columns*4+chars*2;
    if (bytes>8388608) autoWasmRequired('auto_rank_owners','size');
    const output=requireAutoBatch('auto_rank_owners','hex_auto_rank_class_refs',bytes,(run,buffer,ptr)=>{
      const d=new Uint32Array(buffer,ptr,columns);
      const text=new Uint16Array(buffer,ptr+columns*4,chars);
      d[0]=names.length;
      for(let i=0;i<n;++i) {
        d[1+2*i]=rows[i].count;
        d[2+2*i]=rows[i].shared;
      }
      let pos=0;
      for(let i=0;i<names.length;++i) {
        const s=names[i];
        d[base+2*i+1]=s.length;
        for(let j=0;j<s.length;++j) text[pos++]=s.charCodeAt(j);
      }
      if(run(ptr,bytes,n|0x20000000)!==n) return null;
      return d.slice(0,base+2*names.length);
    });
    let pos=0, k=0;
    function take() {
      const first=output[base+2*k]-pos, length=output[base+2*k+1], s=names[k++];
      pos+=s.length;
      return length ? s.slice(first,first+length) : null;
    }
    for(let i=0;i<n;++i) {
      const {addr,count,slotIndex}=rows[i], verdict=output[2+2*i];
      const primaryOwner=take(), sharedOwners=[];
      for(let j=1;j<count;++j) {
        const name=take();
        if(name!==null) sharedOwners.push(name);
      }
      if(verdict) result.set(addr,{addr,primaryOwner,sharedOwners,slotIndex,isShared:verdict===2});
    }
    rows=[]; names=[]; chars=0;
  }
  for(const [key,raw] of source instanceof Map ? source : Object.entries(source)) {
    const obj=raw && typeof raw==='object' ? raw : null;
    const addr=parseAddress(key)??parseAddress(obj?.fnVa);
    if(addr==null) continue;
    const primary=typeof raw==='string' ? raw : obj?.primaryOwner;
    const shared=Array.isArray(obj?.sharedOwners) ? obj.sharedOwners : [];
    if(rows.length>=8192 || chars>500000 || names.length>65536) flush();
    const count=1+shared.length;
    rows.push({addr,count,shared:+!!obj?.isShared,slotIndex:Number.isSafeInteger(obj?.slotIndex)?obj.slotIndex:null});
    for(let i=0;i<count;++i) {
      const value=i?shared[i-1]:primary, name=typeof value==='string'?value:'';
      names.push(name);
      chars+=name.length;
    }
  }
  flush();
  return result.size ? result : null;
}

// REG-AUTO-RANK-REGION (tests/wasm-auto-rank.test.mjs). Providers can
// return unsorted, duplicated VAs. Query the engine's global reference
// index with one inclusive band, preserving the original row ordinals.
// The exclusive end may equal 2^64. Never wrap a foreign VA to fit.
/**
 * @param {bigint | null} lo
 * @param {bigint | null} hi
 * @param {(value: unknown) => bigint | null} parse
 */
function rankRegion(rows, lo, hi, parse) {
  if (lo==null || !rows.length) return rows;
  const max=0xffffffffffffffffn;
  const wide=hi-lo>max+1n;
  const origin=hi>max+1n ? lo : 0n;
  const result=[];
  for (let first=0;first<rows.length;first+=32768) {
    const count=Math.min(32768,rows.length-first);
    const ids=new Uint32Array(count), addresses=new BigUint64Array(count);
    let n=0,left=lo-origin,last=hi-origin-1n;
    if (wide) {
      // REG-REGION-WIDE. For providers spanning more than 2^64 bytes,
      // native lexicographic ordering gives compact, non-aliasing IDs.
      // Equal-length hexadecimal keys have the same order as unsigned
      // addresses. Prefix the digit count to compare different lengths.
      const encode=va=>{
        const digits=va.toString(16);
        return digits.length.toString().padStart(10,'0')+digits;
      };
      const keys=[encode(lo),encode(hi)];
      for (let i=0;i<count;++i) {
        const addr=parse(rows[first+i].addr);
        if (addr==null) continue;
        ids[n++]=first+i;
        keys.push(encode(addr));
      }
      const order=new Map(sortedWords(keys,true).map((key,i)=>[key,BigInt(i)]));
      left=order.get(keys[0]);
      last=order.get(keys[1])-1n;
      for (let i=0;i<n;++i) addresses[i]=order.get(keys[i+2]);
    } else {
      for (let i=0;i<count;++i) {
        const addr=parse(rows[first+i].addr);
        if (addr==null) continue;
        const va=addr-origin;
        if (va<0n || va>max) continue;
        ids[n]=first+i;
        addresses[n++]=va;
      }
    }
    const bands=hi===lo ? 0 : 1;
    const bytes=8+16*(bands+n);
    const order=requireAutoBatch('auto_rank_region','hex_auto_structure',bytes,(run,buffer,ptr)=>{
      const words=new Uint32Array(buffer,ptr,bytes/4);
      const values=new BigUint64Array(buffer,ptr,bytes/8);
      values[0]=0n;
      if (bands) {
        values[1]=left;
        values[2]=last;
      }
      values.set(addresses.subarray(0,n),1+2*bands);
      if (run(ptr,bytes,14,n,bands,0)!==0 || words[1]>n) return null;
      const base=2+4*bands+2*n;
      for (let i=0;i<words[1];++i) {
        const id=words[base+2*i];
        if (id>=n) return null;
        ids[i]=ids[id];
      }
      return ids.subarray(0,words[1]);
    });
    for (const i of order) result.push(rows[i]);
  }
  return result;
}

// These lookups supply immutable input columns. Callers may mutate or retire
// the ProgramIndex after an investigation, so caches never cross a run.
export function* prepareAutoRankSteps(opts) {
  const {dictionary, strings, symbols, vendors, normalizedClassOwners, normalizedRenames,
    regionLo, regionHi, program, ids = PRESET_IDS} = opts;
  const labels = Array.from(strings || []).filter(s => typeof s?.text === 'string');
  const labelHits = yield* matchGoalsSteps(dictionary, labels.map(s => s.text), 0, ids);
  const symbolRows = [];
  const seen = new Set();
  function append(addr, name) {
    if (typeof name === 'string' && name) symbolRows.push({addr,name});
  }
  if (symbols?.symbolCount > 0 || symbols?.renames?.size > 0) {
    const addrs = symbols.addrs || [];
    for (let i = 0; i < addrs.length; ++i) {
      const addr = addrs[i], renamed = normalizedRenames?.get(addr);
      if (renamed) seen.add(addr);
      append(addr, renamed ? renamed.name : symbols.names?.[i]);
    }
    for (const [addr, row] of normalizedRenames || []) if (!seen.has(addr)) append(addr, row.name);
  }
  const names=rankRegion(symbolRows,regionLo,regionHi,opts.safeAddress);
  const nameHits = yield* matchGoalsSteps(dictionary, names.map(s => s.name), 1, ids);
  const ownerIds = new Map(), entries = [], tokens = [], shared = [];
  function ownerEntry(name, entry, isShared) {
    if (!ownerIds.has(name)) ownerIds.set(name,ownerIds.size);
    tokens.push(ownerIds.get(name));
    entries.push(entry);
    shared.push(isShared);
  }
  const ownerRows=normalizedClassOwners?.values() || [];
  for (const entry of regionLo==null ? ownerRows : rankRegion(Array.from(ownerRows),regionLo,regionHi,opts.safeAddress)) {
    if (entry.primaryOwner) ownerEntry(entry.primaryOwner, entry, false);
    for (const name of entry.sharedOwners) ownerEntry(name, entry, true);
  }
  const ownerNames=Array.from(ownerIds.keys());
  const owners={...rankLinks(tokens,ownerNames.length),entries,shared};
  const ownerHits = yield* matchGoalsSteps(dictionary, ownerNames, 10, ids);
  const stateItems = opts.stateKeys?.items || [];
  const stateHits = stateItems.length ? yield* matchGoalsSteps(dictionary, stateItems.map(item => item.key), 11, ids) : null;
  const vendor = vendorLookup(vendors, 7), textVendor = vendorLookup(null, 6);
  const matchedNames = [];
  for (const hits of nameHits.values()) for (const i of hits.keys()) matchedNames.push(names[i].name);
  for (const hits of ownerHits.values()) for (const i of hits.keys()) {
    const name = ownerNames[i];
    matchedNames.push(name);
    for (let k=owners.heads[i];k;k=owners.next[k-1]) matchedNames.push(entries[k-1].primaryOwner);
  }
  for (let i = 0; i < matchedNames.length; i += 2048) {
    yield;
    vendor.load(matchedNames.slice(i, i + 2048));
  }
  yield;
  return {
    ...opts, ids, windows:automaticWindows(program, symbols), lookups:automaticLookups(dictionary, ids), autoWasm:true, labels, labelHits, names, nameHits, owners, ownerNames, ownerHits, stateItems, stateHits, vendor, textVendor,
    nameAt:memo(a => normalizedRenames?.get(a)?.name || symbols?.nameAt?.(a) || null),
    functionAt:memo(a => symbols?.functionCount ? symbols.functionStartAt?.(a) ?? a : a),
    range:memo(a => program.functionRange(a) || null),
    calls:memo(a => program.callCountOf(a)),
    stats:memo((start, end) => program.statsOf(start, end)),
    refs:memo((addr, span) => program.functionsReferencing(addr, span, 60, true)),
    callers:memo(a => program.callersOf(a, 40)), callees:memo((start, end) => program.calleesOf(start, end, 40)),
  };
}

const role = ['non-value','neutral','value'];

function addReason(c, code, points, detail, kind, extra = null) {
  c.reasons.push({ reason:{code, points, detail, kind:kind(code)}, extra });
}
function readLabel(ms, u, users) {
  const sites = Array.isArray(u.sites) ? u.sites.slice() : null;
  return { addr:ms.addr, text:ms.text, term:ms.term, site:u.site, kind:u.kind, users:users.length,
    score:ms.score, complete:users.complete !== false,
    ...(sites ? { sites, siteCount:u.count, sitesComplete:users.complete === true && sites.length === u.count } : {}) };
}

function materializeLabels(ctx, id, flags) {
  const rows = [];
  for (const [i, m] of ctx.labelHits.get(id)) {
    const s = ctx.labels[i];
    const item = {addr:s.addr, text:s.text, score:m.score, diagFactor:m.diagFactor,
      effectiveScore:m.effectiveScore, byteLength:s.oneOf ? 1 : s.byteLength, term:m.term, region:s.region};
    rows.push({...makePick(s.addr, s.addr, s.text, m, 0), item});
  }
  return pick(rows, 0, flags);
}

function materializeNames(ctx, id, flags, machine) {
  const rows = [];
  for (const [i,m] of ctx.nameHits.get(id)) {
    const {addr, name} = ctx.names[i], dest = ctx.functionAt(addr, addr);
    rows.push({...makePick(addr, dest, name, m, 0, +machine.byAddr.has(dest),
      encodeVendor(ctx.vendor(name), flags)), site:addr, dest});
  }
  return pick(rows, 1, flags);
}

function materializeOwners(ctx, id, flags, machine) {
  const rows = [];
  for (const [i, m] of ctx.ownerHits.get(id)) {
    const name = ctx.ownerNames[i];
    const {heads,next,entries,shared:flagsByRow}=ctx.owners;
    for (let k=heads[i];k;k=next[k-1]) {
      const entry=entries[k-1], shared=flagsByRow[k-1], a=entry.addr;
      const bits = +machine.byAddr.has(a) | +shared << 1 | +!!entry.primaryOwner << 2;
      rows.push({...makePick(a, a, name, m, 0, bits, encodeVendor(ctx.vendor(name), flags),
        encodeVendor(ctx.vendor(entry.primaryOwner), flags)), entry, shared});
    }
  }
  return pick(rows, 2, flags);
}

function collectEvidence(ctx, goal, flags, machine, cryptoConstants, notes, kind) {
  const {program} = ctx;
  const keys = identitySlots(), events = [];
  if (Array.isArray(cryptoConstants) && cryptoConstants.length) {
    const spans = referenceSpans(cryptoConstants,true,flags);
    for (const [i,span] of spans.entries()) {
      const hit = cryptoConstants[i];
      if (hit?.address == null) continue;
      const addr = ctx.safeAddress(hit.address);
      if (addr == null) continue;
      const users = program.functionsReferencing(addr, BigInt(span));
      const key = keys(hit.id != null ? String(hit.id) : addr + ':' + (hit.name ?? ''));
      for (const u of users || []) {
        if (u.addr == null && u.site == null) continue;
        const c = machine.candidate(u.addr ?? u.site, u.site);
        events.push({c, input:[c.id, 0, key + 1], code:'crypto-const',
          detail:{algo:hit.id, name:hit.name, addr, site:u.site}});
      }
    }
  }

  const labels = materializeLabels(ctx, goal.id, flags);
  if (labels.capped) notes.push('string-matches-sampled:' + labels.selected.length + '/' + labels.all.length);
  let referenced = false;
  const spans = referenceSpans(labels.selected.map(r => r.item));
  for (const [i,{item:ms}] of labels.selected.entries()) {
    const span = BigInt(spans[i]);
    const users = ctx.refs(ms.addr + ':' + span, ms.addr, span);
    if (users.length) referenced = true;
    for (const u of users) {
      if (u.addr == null && u.site == null) continue;
      const c = machine.candidate(u.addr ?? u.site, u.site);
      c.value.strings.push(readLabel(ms, u, users));
      events.push({c, input:[c.id, 1, keys(ms.text) + 1, ms.score, ms.effectiveScore], code:'string-ref',
        detail:{text:ms.text, addr:ms.addr, site:u.site, term:ms.term, refKind:u.kind,
          users:users.length, complete:users.complete !== false}});
    }
  }
  if (program && labels.all.length && !referenced) notes.push('strings-unreferenced');

  if (goal.id === 'network') {
    for (const { caller, detail } of networkCallers(ctx.symbols, program, ctx.regionLo, ctx.regionHi, true)) {
      const c = machine.candidate(caller, detail.site);
      events.push({c, input:[c.id, 4], code:'callee-name', detail});
    }
  }
  const names = materializeNames(ctx, goal.id, flags, machine);
  if (names.capped) notes.push('name-matches-capped');
  for (const row of names.selected) {
    const c = machine.candidate(row.dest, row.site);
    c.alias = row.name;
    events.push({c, input:[c.id, 2, row.match.flags, row.match.score, row.weight], code:'name-match',
      detail:{name:row.name, term:row.match.term, role:role[row.match.flags & 3]}});
  }
  const owner = materializeOwners(ctx, goal.id, flags, machine);
  if (owner.capped) notes.push('class-owner-matches-capped');
  for (const {name, entry, shared, weight, match} of owner.selected) {
    const c = machine.candidate(entry.addr, entry.addr);
    events.push({c,input:[c.id, 3, match.flags, match.score, weight], code:'class-owner',
      detail:{owner:name, name, primaryOwner:entry.primaryOwner, sharedOwners:entry.sharedOwners,
        slotIndex:entry.slotIndex, isShared:entry.isShared, term:match.term, matchKind:shared?'shared':'primary'}});
  }
  // Kept apart: a later key can only replace the function's earlier vote.
  const stateRows = new Map();
  // REG-SAVED-VALUE-RIVAL (tests/saved-value-answer.test.mjs): one function that
  // writes both "coin" and "gem" is as undecided as two functions that do.
  const written = new Map();
  for (const [i,m] of ctx.stateHits?.get(goal.id) || []) {
    const {key, uses} = ctx.stateItems[i];
    for (const use of uses) {
      if (ctx.regionLo != null && (use.addr < ctx.regionLo || use.addr >= ctx.regionHi)) continue;
      const c = machine.candidate(use.addr, use.site);
      if (m.exact && use.writes && !use.serializer) written.set(c, [...(written.get(c) || []), { key, place:ctx.stateItems[i].place, points:use.points }]);
      events.push({c, input:[c.id, 5, +!!m.exact, m.score, use.points], code:'state-key', use, place:ctx.stateItems[i].place,
        detail:{key, term:m.term, site:use.site, writes:use.writes, updates:use.updates,
          serializer:use.serializer, named:use.named, writers:use.writers}});
    }
  }
  for (const row of ctx.fieldLabels?.get(goal.id) || []) {
    if (ctx.regionLo != null && (row.addr < ctx.regionLo || row.addr >= ctx.regionHi)) continue;
    const c = machine.candidate(row.addr, row.site);
    (c.value.labels ??= []).push(row.label);
    events.push({c, input:[c.id, 5, 1, 1, row.points, +(row.reader === row.addr)], code:'field-label',
      detail:{label:row.label, site:row.site, keyed:row.keyed, reader:row.reader, delegated:row.delegated}});
  }
  // Last: the engine adds these only to functions that already have a vote or
  // are called by code that names the purpose.
  for (const row of ctx.valueForms?.get(goal.id) || []) {
    if (ctx.regionLo != null && (row.addr < ctx.regionLo || row.addr >= ctx.regionHi)) continue;
    const c = machine.candidate(row.addr, row.site);
    events.push({c, input:[c.id, 6, +(row.detail?.where === 'caller'), 0, row.points], code:'value-form', detail:row.detail});
  }
  for (const e of machine.execute(stage.evidence, events).emitted) {
    if (e.code === 'state-key' || e.code === 'field-label') {
      if (e.out[2]) stateRows.set(e.c, e);
      continue;
    }
    addReason(e.c, e.code, e.out[0], e.detail, kind, e.out[1]);
  }
  for (const [c,e] of stateRows) if (e.code === 'state-key') {
    const others = (written.get(c) || []).filter(row => row.points >= 0.85 * e.use.points && row.place && e.place
      && (row.place.base !== e.place.base || row.place.offset !== e.place.offset || row.place.indirect !== e.place.indirect));
    if (others.length) e.detail = { ...e.detail, others:others.map(row => row.key) };
  }
  for (const [c,e] of stateRows) addReason(c, e.code, Math.round(e.out[2]), e.detail, kind);
  return labels;
}

function resolver(ctx, id, machine, kind, goalBits) {
  const index = ctx.ids.indexOf(id);
  const features = new Map([[null, {flags:4,score:0}], ['', {flags:4,score:0}]]);
  const owners = new Map([[null, {flags:0}]]);
  const attribution = [null];
  function load(cache, values, mode) {
    const names = Array.from(new Set(values)).filter(v => !cache.has(v));
    if (!names.length) return;
    const rows = scanLexicon(ctx.dictionary, names, mode, index);
    for (const row of rows) cache.set(names[row.index], row);
  }
  function nameAt(addr) { return ctx.nameAt(addr, addr); }
  function classify(selected, extra = [], deferred = false) {
    const names = [], ownerNames = [], texts = [];
    for (const c of selected) {
      const v = c.value, entry = ctx.normalizedClassOwners?.get(c.addr);
      v.name = nameAt(c.addr) || c.alias || null;
      names.push(v.name);
      if (entry?.primaryOwner) { v.classOwner = entry.primaryOwner; ownerNames.push(v.classOwner); }
      if (entry?.sharedOwners?.length) v.sharedOwners = entry.sharedOwners;
      if (v.sharedOwners && !v.classOwner) names.push(...v.sharedOwners);
      for (const s of v.strings) texts.push(s.text);
      if (v.labels) texts.push(...v.labels);
    }
    load(features, names.concat(extra), 3);
    load(owners, ownerNames, 4);
    ctx.vendor.load(names.concat(ownerNames));
    ctx.textVendor.load(texts);
    const events = [];
    for (const c of selected) {
      const v = c.value;
      c.symbol = features.get(v.name);
      const flags = c.symbol.flags, owner = owners.get(v.classOwner || null).flags;
      const emit = (type, hit, detail) => {
        const ref = hit ? attribution.push({...hit, ...detail}) - 1 : 0;
        events.push({c, input:[c.id,flags,owner,encodeVendor(hit, goalBits),ref,type]});
      };
      emit(0, ctx.vendor(v.name), {where:'name',name:v.name});
      if (v.classOwner) emit(1, ctx.vendor(v.classOwner), {where:'class-owner',name:v.classOwner});
      else for (const name of v.sharedOwners || []) emit(2, ctx.vendor(name), {where:'class-owner',name});
      for (const s of v.strings) emit(3, ctx.textVendor(s.text), {where:'string',text:s.text});
      // REG-LIBRARY-LABEL (tests/goal-own-code.test.mjs): the text of a field label
      // names the library too. The polygon check of a physics library, whose
      // message says CP_CONVEX_HULL(), was the first function listed for HP.
      for (const text of v.labels || []) emit(3, ctx.textVendor(text), {where:'string',text});
    }
    if (events.length) machine.execute(stage.classify, events);
    if (!deferred) finish(selected);
  }
  function finish(selected) {
    if (!selected.length) return;
    const final = selected.map(c => ({c, input:[c.id,c.symbol.flags,0,0,0,4]}));
    for (const {c,out} of machine.execute(stage.classify, final).emitted) {
      const vendor = attribution[out[2]];
      c.value.vendor = vendor;
      if (out[1]) addReason(c, 'vendor', out[1], {vendor:vendor.vendor,kind:vendor.kind,
        where:vendor.where,name:vendor.name || null,text:vendor.text || null}, kind);
    }
  }
  function graph(notes) {
    const {ids} = machine.execute(stage.seeds);
    const base = machine.rows.length;
    const edges = [];
    function append(src, list, outgoing) {
      for (const edge of list) {
        if (edge.addr == null) continue;
        const dst = machine.candidate(edge.addr, edge.site);
        edges.push({src,dst,edge,outgoing,name:nameAt(dst.addr)});
      }
    }
    for (const id of ids) {
      const c = machine.rows[id], a = c.value.addr;
      const range = ctx.range(a, a);
      if (range?.start === a && range.end != null) {
        append(c, ctx.callees(range.start + ':' + range.end, range.start, range.end), true);
      } else notes.push('callee-range-unknown:' + a);
      append(c, ctx.callers(a, a), false);
    }
    if (!edges.length) return;
    const added = machine.rows.slice(base);
    classify(added, edges.map(e => e.name), true);
    const events = edges.map(e => ({input:[e.src.id,e.dst.id,+e.outgoing,features.get(e.name).score], e, out:null}));
    for (const {e,out} of machine.execute(stage.expand, events).emitted) {
      const {src,dst,edge,outgoing,name} = e;
      if (out[1]) addReason(src, outgoing?'callee-name':'caller-name', out[3], {name,addr:edge.addr,site:edge.site}, kind);
      if (out[0]) addReason(dst, outgoing?'called-by-match':'calls-match', out[0], outgoing
        ? {from:src.value.addr,fromName:src.value.name,site:edge.site}
        : {to:src.value.addr,toName:src.value.name,site:edge.site}, kind);
    }
    finish(added);
  }
  return {classify, finish, graph};
}

function body(ctx, machine, kind) {
  const {ids} = machine.execute(stage.scan);
  const events = [];
  for (const id of ids) {
    const c = machine.rows[id], v = c.value, a = v.addr;
    v.calledCount = ctx.calls(a, a);
    const range = ctx.range(a, a);
    if (range?.start === a && range.end != null) {
      v.stats = ctx.stats(a + ':' + range.end, a, range.end);
      v.range = range;
    }
    const st = v.stats;
    events.push({c,input:[id,v.calledCount || 0,st?.total || 0,st?.numeric || 0,st?.store || 0,st?.cmp || 0]});
  }
  for (const {c,out} of machine.execute(stage.body, events).emitted) {
    const st = c.value.stats;
    if (out[1] || c.value.calledCount >= 3) addReason(c, 'popular', out[1], {n:c.value.calledCount,complete:!ctx.program.callsCapped}, kind);
    if (!st) continue;
    const complete = st.covered !== false;
    if (out[2]) addReason(c, 'numeric', out[2], {mul:st.mul,div:st.div,fmul:st.fmul,farith:st.farith,complete}, kind);
    if (out[3]) addReason(c, 'store', out[3], {n:st.store,complete}, kind);
    if (out[4]) addReason(c, 'compare', out[4], {n:st.cmp,complete}, kind);
    if (out[5]) addReason(c, 'size-penalty', out[5], {n:st.total,complete}, kind);
  }
}

// Timers which the program itself runs down. The shared ones may introduce a
// function that nothing else named.
function timers(ctx, machine, resolve, kind) {
  const rows = (ctx.countdowns?.rows || [])
    .filter(({addr}) => ctx.regionLo == null || (addr >= ctx.regionLo && addr < ctx.regionHi));
  const total = rows.reduce((n, row) => n + +!!row.shared, 0), first = machine.rows.length;
  const events = rows.filter(row => row.shared || machine.byAddr.has(row.addr)).map(({addr, site, shared}) => {
    const c = machine.candidate(addr, site);
    return {c, input:[c.id, shared ? late.sharedTimer : late.ownTimer, total], detail:{site, shared:!!shared, ...(shared ? {total} : {})}};
  });
  if (!events.length) return;
  resolve.classify(machine.rows.slice(first), [], true);
  for (const {c, out, detail} of machine.execute(stage.late, events).emitted) addReason(c, 'countdown', out[0], detail, kind);
  resolve.finish(machine.rows.slice(first));
}

// A body whose end is only known from the next function. It may order what a
// name or an owner already found, and never sets an extent.
function boundedBodies(ctx, machine, kind) {
  const {action} = ctx.operation ?? {};
  const calculates = action === 'calculate', updates = !!ctx.operationCode && (action === 'set' || action === 'update');
  if (!calculates && !updates) return;
  const rows = Array.from(machine.execute(stage.bounded).ids, id => machine.rows[id])
    .map(c => ({c, addr:c.value.addr, range:ctx.range(c.value.addr, c.value.addr)}))
    .filter(row => row.range?.start === row.addr && row.range.end == null);
  const events = [], bodies = [];
  if (!rows.length) return;
  for (const [i, end] of ctx.windows(rows).entries()) {
    if (!end) continue;
    const {c, addr} = rows[i], st = ctx.stats(addr + ':' + end, addr, end);
    if (!st?.covered) continue;
    if (calculates) events.push({c, input:[c.id, late.partialNumeric, +(st.ret > 0), Math.min(st.fmul, st.farith), Math.min(st.mul, st.div)],
      code:'partial-numeric', detail:{mul:st.mul, div:st.div, fmul:st.fmul, farith:st.farith, complete:false}});
    if (updates && st.indcall >= 3) bodies.push({c, start:addr, end});
  }
  for (const [i, hit] of virtualUpdates(ctx.operationCode, bodies).entries()) {
    if (hit) events.push({c:bodies[i].c, input:[bodies[i].c.id, late.virtualUpdate], code:'virtual-update',
      detail:{purposeVerified:false, complete:false}});
  }
  if (!events.length) return;
  for (const {c, out, code, detail} of machine.execute(stage.late, events).emitted) addReason(c, code, out[0], detail, kind);
}

// Statistical read-modify-write shapes. Last, so that a shape-only row cannot
// lead to further rows or collect points for generic arithmetic.
function increases(ctx, goal, machine, resolve, kind) {
  if (goal.expects?.increase !== true || !ctx.shapes?.size) return null;
  const {candidates, limited, limit} = increaseLeads(ctx.shapes, ctx.program), first = machine.rows.length;
  const events = candidates.map(detail => {
    const c = machine.candidate(detail.addr, detail.site);
    return {c, input:[c.id, late.increaseShape, +detail.identityKnown], detail};
  });
  if (events.length) {
    resolve.classify(machine.rows.slice(first), [], true);
    for (const {c, out, detail} of machine.execute(stage.late, events).emitted) {
      c.value.structuralOnly = true;
      addReason(c, 'increase-shape', out[0], detail, kind);
    }
  }
  return limited ? { capped:true, reason:'increase-shapes-capped', limit } : null;
}

function publish(machine, c) {
  const v = c.value;
  if (c.published) return v;
  const stats = machine.read(c);
  v.score = stats.score;
  v.confidence = stats.confidence;
  v.stars = stats.stars;
  for (const {reason,extra} of c.reasons) {
    if ((stats.flags & 128) && reason.code === 'string-ref') reason.points = extra;
    v.reasons.push(reason);
  }
  c.published = true;
  return v;
}

const ORDER_ONLY = new Set(['partial-numeric', 'virtual-update']);
// The candidates that later steps may verify: without shape-only rows, and in
// the order that they had before any order-only points.
function semanticOrder(machine, limit, flags) {
  const {ids} = machine.execute(stage.final, [], flags | SEMANTIC_ORDER);
  return Array.from(ids.subarray(0, limit), id => {
    const value = publish(machine, machine.rows[id]), points = machine.read(machine.rows[id]).orderOnly;
    return points ? {...value, score:value.score - points, reasons:value.reasons.filter(r => !ORDER_ONLY.has(r.code))} : value;
  });
}

function finalize(ctx, machine, limit, flags = 0, typed = false) {
  const {ids, slots, total} = machine.execute(stage.final);
  const values = [];
  for (const id of ids) {
    values.push(publish(machine, machine.rows[id]));
  }
  const semanticCandidates = typed ? semanticOrder(machine, limit, flags) : values.slice(0, limit);
  const events = [];
  if (typeof ctx.program?.statsOf === 'function' && slots.length) {
    const entries = Array.from(slots, slot => {
      const addr = values[slot].addr;
      return {addr,range:ctx.range(addr,addr)};
    });
    const ends = ctx.windows(entries);
    for (const [i,slot] of slots.entries()) {
      const c = values[slot], a=c.addr, end=ends[i];
      const stats = end ? ctx.stats(a + ':' + end, a, end) : null;
      events.push({slot,c,input:[ids[slot],+(stats?.covered === true),stats?.ret || 0,stats?.numeric || 0,stats?.load || 0,stats?.store || 0]});
    }
  }
  if (events.length) {
    machine.execute(stage.ties, events);
    for (const {slot,out} of events) {
      if (!out[2]) continue;
      const source = events[out[2] - 1];
      values[slot] = source.out[1] === 2 ? {...source.c,bodyHint:'numeric-store'} : source.c;
    }
  }
  const candidates = values.slice(0, limit);
  sortReasons(Array.from(new Set([...semanticCandidates,...candidates].map(c => c.reasons)), reasons => ({reasons})));
  return {candidates, semanticCandidates, total};
}

export function* rankAutoGoalSteps(ctx, goal, limit, cryptoConstants, reasonKind) {
  if (isAutoGoal(goal)) bindAutoGoal(goal, ctx.lookups.forGoal(goal));
  const notes = [];
  let leadSampling = null;
  if (!ctx.program) notes.push('no-program-index');
  const typed = !!ctx.typed;
  const flags = goalFlags(goal, ctx.program, presetScopeLexicon.values.has(goal.id)) |
    (typed ? ASKED | (ctx.operation ? KEEP_TIES : 0) | (goal.persistenceDirection === 'input' ? RESTORES : 0) : 0);
  const machine = scoreMachine(flags, limit);
  const labels = collectEvidence(ctx, goal, flags, machine, cryptoConstants, notes, reasonKind);
  yield;
  const resolve = resolver(ctx, goal.id, machine, reasonKind, flags);
  resolve.classify(machine.rows);
  yield;
  if (ctx.program) {
    resolve.graph(notes);
    yield;
    if (typed) timers(ctx, machine, resolve, reasonKind);
    body(ctx, machine, reasonKind);
    yield;
    if (typed) {
      boundedBodies(ctx, machine, reasonKind);
      leadSampling = increases(ctx, goal, machine, resolve, reasonKind);
      yield;
    }
  }
  return {
    ...finalize(ctx, machine, limit, flags, typed), matchedStrings:labels.all.map(r => r.item),
    matchedStringsComplete:!labels.capped, notes, leadSampling,
  };
}
