// @ts-check
import { locationOperations } from './auto-location-wasm.js';
import { lookupForAutoGoal } from '../goals.js';
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { automaticEvidenceInputs, evidence, FAMILY, GROUP, EVIDENCE, ADAPTER_EVIDENCE } from '../evidence.js';

const families = Object.values(FAMILY);
const groups = [null, ...Object.values(GROUP)];
const verdicts = ['none', 'ambiguous', 'likely', 'confirmed'];
const missing = ['need-name-evidence', 'need-verification', 'need-independent-evidence',
  'need-more-evidence', 'need-separation', 'unverified-rival', 'no-name', 'verification-budget', 'unverified-contender', 'no-physical-offset', 'scope-unverified', 'no-candidate', 'need-object-identity'];
// Dictionary order is the stable wire ID for a code, including when
// different factories share the same observation.
const codes = new Map([...Object.keys(EVIDENCE), ...Object.keys(ADAPTER_EVIDENCE)].sort().map((key,i) => [key,i]));
const H = 52, W = 22;
const meta = new WeakMap();
function send(data, cmd, n = 0, m = 0, read = null, words = data.length) {
  const size = words * 8;
  return requireAutoBatch('auto_fusion', 'hex_auto_fusion', size, (run, buffer, ptr) => {
    const view = new Float64Array(buffer, ptr, words);
    view.set(data, words - data.length);
    if (run(ptr, size, cmd, n, m) !== 0) return null;
    if (read) return read(view);
    data.set(view);
    return true;
  });
}
function num(x) { return typeof x === 'number' ? x : NaN; }
function intern(table, key) {
  if (typeof key !== 'string' || !key) return 0;
  const token=table.get(key);
  if (token) return token;
  table.set(key,table.size+1);
  return table.size;
}
function fusionInput(items, opts) {
  const { rows, curve } = automaticEvidenceInputs(items, opts);
  const points = Array.isArray(curve) ? curve : [];
  const n = rows.length;
  if (n > 1024 || points.length > 8192) autoWasmRequired('auto_fusion','record_size');
  return { rows, points, length:H + W*n + 2*points.length };
}
function writeObservations(d,at,rows,points,sources,correlated) {
  let unknown;
  for (const r of rows) {
    d[at++]=codes.get(r.code) ?? codes.size+intern(unknown ??= new Map(),r.code);
    d[at++]=families.indexOf(r.family);
    d[at++]=groups.indexOf(r.group);
    d[at++]=+r.id | +(r.kind==='verified')<<1 | +!!r.explicitLr<<2 |
      +r.staticFactory<<3 | +!!r.detail<<4;
    d[at++]=intern(sources,r.detail?.sourceKey);
    d[at++]=intern(correlated,r.correlated);
    d[at++]=r.lr;
    d[at++]=num(r.strength);
    d[at++]=r.cap;
    d[at++]=num(r.tableLr);
    d[at++]=num(r.tableCap);
    d[at++]=num(r.requestedCap);
  }
  for (const pt of points) {
    d[at++]=num(pt.score);
    d[at++]=num(pt.observed);
  }
  return at;
}
// Only transfer observations. The engine expands authenticated flags,
// pools identities per candidate and computes all score and reason columns.
// Capture caller-owned getters before borrowing shared scratch.
function scorePacket(packet, words, opts) {
  const sources = new Map(), correlated = new Map();
  const size = packet.reduce((total,{input}) => total+5+12*input.rows.length+2*input.points.length,0);
  const d = new Float64Array(size);
  let at = 0;
  for (const {input:{rows,points}} of packet) {
    d[at++]=rows.length;
    d[at++]=points.length;
    d[at++]=num(opts.candidates);
    d[at++]=num(opts.absent);
    d[at++]=num(opts.prior);
    at=writeObservations(d,at,rows,points,sources,correlated);
  }
  return send(d,21,packet.length,size,view => packet.map(({input,offset}) =>
    readFusion(view.subarray(offset,offset+input.length),input)),words);
}
function fuse(items, opts = {}) {
  const input = fusionInput(items, opts);
  return scorePacket([{input,offset:0}],input.length,opts)[0];
}

function fuseBatch(candidates, opts = {}) {
  let packet = [], words = 0;
  function flush() {
    if (!packet.length) return;
    const results = scorePacket(packet,words,opts);
    // Candidate setters may reenter the engine. Publish only after reset.
    for (let i=0;i<packet.length;++i) packet[i].candidate.fusion=results[i];
    packet = [];
    words = 0;
  }
  for (const candidate of candidates) {
    const input = fusionInput(candidate.evidence, opts);
    if (packet.length === 256 || words + input.length > 131072) flush();
    packet.push({ candidate, input, offset:words });
    words += input.length;
  }
  flush();
}
function readFusion(d, { rows }, preset = false) {
  if (!(d[51]>=256 && d[51]<=271)) autoWasmRequired('auto_fusion','summary');
  const out = {
    prior: d[0], rawLogOdds: d[1], logOdds: d[2], rawProbability: d[3], probability: d[4],
    calibrated: !!(d[51]&8), verified: d[5], identifying: d[6], corroborationScale: d[7],
    items: [], families: [], groups: [], independentGroups: d[51]&7, byFamily: {}, byGroup: {},
  };
  for (let i = 0; i < 7; ++i) {
    const f = d[16+i]-1, pos = d[30+i]-1, g = d[37+i];
    if (f >= 0) out.byFamily[families[f]] = d[23+f];
    if (pos >= 0) out.families.push(families[pos]);
    if (g) {
      out.byGroup[groups[g]] = d[43+g];
      if (d[10] & (1<<g)) out.groups.push(groups[g]);
    }
  }
  for (let i = 0; i < d[8]; ++i) {
    const id = d[H+W*i+15], at = H + W*id;
    const { code, family, kind, id: identifies, detail } = rows[preset ? d[at] : id];
    out.items.push({ code, strength: d[at+8], lr: d[at+7], family, kind, id: identifies, detail: preset ? id : detail,
      applied: d[at+11], factor: d[at+12], nth: d[at+13] });
  }
  const reasons = [];
  for (let i = 0; i < d[9]; ++i) {
    const id = d[H+W*i+16], at = H + W*id;
    const { code, family, kind } = rows[preset ? d[at] : id];
    reasons.push({ code, family, kind, applied: d[at+18], count: d[at+17],
      detail: preset ? d[at+20] : rows[d[at+20]].detail, factor: d[at+19] });
  }
  meta.set(out, { reasons, score: d[11], stars: [d[12],d[13],d[12],5], mask: d[10], unknown: d[15], tied: d[14] });
  return out;
}
function decide(list, opts = {}) {
  const [top = null, runnerUp = null] = list;
  const f = top?.fusion, details = meta.get(f);
  const d = new Float64Array(H);
  d[16] = Number(!top);
  d[17] = Number(opts.objectUnknown === true);
  if (top) d.set([f.logOdds, Number(!!runnerUp), runnerUp?.fusion.logOdds ?? 0, f.probability, f.identifying,
    f.verified, details.mask, Number(opts.allowTrustedTwoGroup === true), Number(opts.hasUnverifiedNameRival === true),
    verdicts.indexOf(opts.maxVerdict), details.unknown]);
  send(d, 1);
  return decision(d,top,runnerUp);
}
function decision(d,top,runnerUp) {
  return { verdict: verdicts[d[0]], top, runnerUp, margin: d[1], marginRatio: d[2],
    independentGroups: d[3], missing: missing.filter((_, i) => d[4] & (1<<i)) };
}
function orderPacket(list, field, preset = false) {
  const keys = list.map(c => field && c.source === 'cxx' ? String(c.key ?? '') : '');
  const m = keys.reduce((bytes,key) => bytes + key.length, 0);
  if (H+9*list.length+m>1048576) autoWasmRequired('auto_fusion','order_size');
  const d = new Float64Array(H + list.length*9 + m);
  let pos = 0;
  for (let i=0;i<list.length;++i) {
    const c=list[i], key=keys[i], at=H+9*i;
    if (!preset) {
      d[at]=Number(!!(field ? c.recallLane : c.objectUnknown));
      d[at+1]=c.fusion.logOdds;
      d[at+2]=c.fusion.rawLogOdds;
      d[at+3]=Number(!!c.askedBySpelling);
    }
    d[at+4]=Number(preset ? c.nameHit?.exactTier==='spelling' : !!c.askedByIvarSpelling);
    d[at+5]=Number(c.source==='cxx');
    d[at+6]=pos;
    d[at+7]=key.length;
    for (let j = 0; j < key.length; ++j) d[H+list.length*9+pos++] = key.charCodeAt(j);
  }
  return {d,field,n:list.length,m};
}
function orderIndices({d,field,n,m},limit) {
  return send(d, field ? 3 : 2, n, m, view => {
    const ids = new Uint32Array(Math.min(n,limit));
    for (let i=0;i<ids.length;++i) ids[i]=view[H+9*i+8];
    return ids;
  });
}
function order(list, field = false) {
  const packet=orderPacket(list,field), copy=list.slice();
  const sorted=orderIndices(packet,copy.length);
  for (let i = 0; i < list.length; ++i) list[i] = copy[sorted[i]];
  return list;
}
function explain(f, limit = 12) { return meta.get(f).reasons.slice(0, limit); }
function stars(f, verdict) { return meta.get(f).stars[verdicts.indexOf(verdict || 'none')]; }
function fieldPrior(list, universe, preset = false) {
  const d = new Float64Array(H + 4*list.length);
  d[0] = universe || 0;
  if (preset) {
    // Presets have no literal-query or recall flags; the raw member owns anonymity.
    for (let i=0;i<list.length;++i) d[H+4*i+3]=Number(list[i].source==='cxx' && !!list[i].iv.anonymous);
  } else {
    for (const [i,c] of list.entries()) d.set([Number(!!c.askedByName),Number(!!c.recallLane),
      Number(!!(c.askedBySequence || c.askedByWords)),Number(c.source === 'cxx' && !!c.anonymous)], H+4*i);
  }
  return send(d,4,list.length,0,view=>view[0]);
}
function fieldPlan(list, opts, checked, final = false) {
  const d = new Float64Array(H + 6*list.length);
  d[0] = num(opts.verifiedFamilyCap);
  let at=H;
  for (const c of list) {
    const f=c.fusion;
    // REG-FIELD-PACKED. Preserve the order of public property reads.
    let flags=Number(!!f.verified) | (Number(c.physicalOffsetKnown===false)<<1);
    d[at+1]=f.logOdds;
    d[at+2]=f.rawLogOdds;
    d[at+3]=f.byFamily.name || 0;
    flags|=(Number(!!c.verified)<<2) | (Number(!!checked?.has(c.key))<<3) | (Number(c.offset===null)<<4);
    d[at]=flags | (Number(c.context?.peripheralPurposeScope===true)<<5);
    d[at+4]=f.corroborationScale;
    d[at+5]=f.byFamily.verified || 0;
    at+=6;
  }
  if (final) {
    const top=list[0].fusion, details=meta.get(top);
    d.set([details.mask,Number(opts.allowTrustedTwoGroup!==false),
      opts.hasUnverifiedNameRival==null ? -1 : Number(opts.hasUnverifiedNameRival===true),
      verdicts.indexOf(opts.maxVerdict),details.unknown,Number(opts.budgetExhausted===true),
      opts.unverifiedContenderCount || 0],6);
    d.set([top.probability,top.identifying,top.verified],16);
  }
  return send(d,final ? 27 : 26,list.length,0,view=>view.slice(0,final ? 21 : 2));
}
// REG-QUERY-LANES. The engine picks the lane of every typed match.
function narrowFields(list, universe, rescue) {
  const ratios=list.map(c => (c.evidence || []).map(e => num(e?.lr))), keys=list.map(c => String(c.key ?? ''));
  const m=ratios.reduce((total,r) => total+r.length,0), chars=keys.reduce((total,key) => total+key.length,0);
  if (H+7*list.length+m+chars>1048576) autoWasmRequired('auto_fusion','field_count');
  const d=new Float64Array(H+7*list.length+m+chars);
  d.set([rescue,Math.max(0,universe || 0)]);
  let at=H+7*list.length, pos=0;
  for (const r of ratios) { d.set(r,at); at+=r.length; }
  for (const [i,c] of list.entries()) {
    d.set([flag(c.askedByName) | flag(c.askedBySpelling)<<1 | flag(c.askedByIvarSpelling)<<2 |
      flag(c.askedBySequence)<<3 | flag(c.askedByWords)<<4 | flag(c.askedByPlural)<<5 |
      flag(c.askedByPluralSequence)<<6 | flag(c.source==='cxx')<<7,pos,keys[i].length,ratios[i].length],H+7*i);
    for (let j=0;j<keys[i].length;++j) d[at+pos++]=keys[i].charCodeAt(j);
  }
  const row=(view,i,k) => view[H+7*i+k];
  const {lanes,order,summary}=send(d,40,list.length,m,view => ({ summary:view.slice(0,8),
    lanes:list.map((_,i) => row(view,i,4)), order:Array.from({length:view[0]},(_,i) => row(view,i,6)) }));
  for (const [i,c] of list.entries()) if (lanes[i]) c.recallLane=true;
  const [,byNameCount,bySpellingCount,askedCount,lexicalRescueCount,structuralCount,narrowed,priorCount]=summary;
  return { candidates:order.map(i => list[i]), byNameCount, bySpellingCount, askedCount, lexicalRescueCount,
    structuralCount, narrowed:!!narrowed, priorCount };
}
function contenders(list, checked, opts) {
  if (!list.length) return [];
  const d = fieldPlan(list,opts,checked);
  return { length: d[1], 0: { candidate:list[d[0]] } };
}
function fieldResult(list, priorCandidates, opts) {
  const d = fieldPlan(list,opts,null,true);
  const unverified = opts.hasUnverifiedNameRival ?? !!d[20];
  const count = opts.unverifiedContenderCount || 0;
  const result = decision(d,list[0],d[19] ? list[d[19]] : null);
  for (const c of list) {
    c.probability = c.fusion.probability;
    c.stars = stars(c.fusion,c === result.top ? result.verdict : null);
    c.why = explain(c.fusion);
  }
  return { ...result,candidates:list, priorCandidates, priorStableAcrossVerification:true,
    hasUnverifiedNameRival:unverified, unverifiedContenderCount:count };
}
// Registered presets rank in one packet. A typed request adds the literal
// spelling, sequence and lane rules, which need the whole evidence per member.
const kinds = ['', 'object','pointer','cstring','class','selector','block',
  'int','uint','float','double','bool','struct','union','array'];
const typeNames = ['unknown','objc-object','pointer','primitive','struct'];
const nameCodes = ['', 'field-name-exact','field-name-strong','field-name-weak'];
const askedCodes = ['field-name-exact-spelling','field-name-exact-normalized','field-name-contains','field-name-words'];
const fitId = { conflict:-1, unknown:0, fit:1 };
const flag = v => Number(Boolean(v));
const textFlag = value => flag(typeof value === 'string' && value.trim());

// Serialize all three independent sources. The engine selects the source,
// validates it and supplies the final read and write counts.
function proofFlags(p) {
  return flag(p?.accessProven===true) | textFlag(p?.proofId)<<1 |
    textFlag(p?.provenance?.producer)<<2 | textFlag(p?.provenance?.language)<<3 |
    flag(typeof p?.provenance==='object' && p.provenance!==null)<<4;
}
function proofOffset(x) {
  return typeof x==='symbol' ? NaN : Number(x ?? NaN);
}
function proofDetail(r,v) {
  const {iv,cls}=r;
  const counts={loads:v[40],stores:v[41]};
  if (v[55]===3) {
    const {receiver,member}=iv.provenance[0];
    const snapshotId=receiver.snapshotId??member.snapshotId;
    return {
      proofId:`cxx:${snapshotId}:${receiver.digest.trim()}:${member.digest.trim()}`,
      provenance:{producer:'cxx-member-index',language:'cxx',snapshotId,
        functionId:member.functionId??receiver.functionId??null,
        functionAddress:member.functionAddress??receiver.functionAddress??null,
        via:'cxx-this',sources:iv.provenance},
      source:'cxx',className:cls.name??null,offset:iv.offset,size:iv.size??null,...counts,
    };
  }
  const cached=v[55]===2;
  const p=cached ? iv.precomputedProof : r.proof;
  return {proofId:p.proofId.trim(),provenance:p.provenance,source:p.provenance.language,
    className:p.className??(cached ? cls.name : null)??null,
    offset:p.offset??iv.offset,size:p.size??(cached ? iv.size : null)??null,...counts};
}

// How a member met the words the person typed. Asked in auto_fusion.cpp.
function askedBits(hit, text) {
  return !hit ? 0 : flag(hit.literal) | flag(hit.sequence)<<1 | flag(hit.words)<<2 |
    flag(hit.exactTier==='spelling')<<3 | flag(hit.isPluralMatch && hit.term===text)<<4;
}
function putField(d,at,packed,r,lookup) {
  const {iv,ctx,accessors:a,nameHit:h,propHit:b}=r;
  const prop=iv.property;
  const proof=r.proof, cache=iv.precomputedProof;
  const first=Array.isArray(iv.provenance) ? iv.provenance[0] : null;
  const receiver=first?.receiver,member=first?.member;
  const memberFlags=flag(receiver) | flag(member?.accessProven===true)<<1 |
    flag(receiver?.snapshotId??member?.snapshotId)<<2 |
    textFlag(receiver?.digest)<<3 | textFlag(member?.digest)<<4;
  const propFit=prop ? lookup.type(prop.type || iv.declaredType) : 'unknown';
  // REG-AUTO-PRESET-FUSION (tests/wasm-auto-fusion.test.mjs). Coerce to
  // doubles before encoding missing counts. A string like 'bad' becomes
  // NaN on transfer, making the engine count a slot that the JS projection
  // omits and shifting every later detail index.
  const selectors=+(ctx.selectors||0)||0, strings=+(ctx.strings||0)||0;
  if (packed) {
    // FieldInput in auto_fusion.cpp. Preserve the three-state primary
    // name (no hit, independent hit, same object as the property hit).
    d[at++]=(h && h===b ? 2 : flag(h)) | flag(h?.exact)<<2 | flag(b)<<3 | flag(b?.exact)<<4 |
      flag(ctx.categoryHit)<<5 | flag(ctx.nameHit)<<6 | flag(ctx.vendorConflict)<<7 |
      flag(a.getter)<<8 | flag(a.setter)<<9 | flag(iv.anonymous)<<10 | flag(iv.conflict)<<11 |
      flag(r.cxx)<<12 | flag(proof!=null)<<13 | flag(typeof cache==='object' && cache!==null)<<14 |
      flag(cache?.offset!=null)<<15 | flag(ctx.vendor?.confidence==='high')<<16;
    d.set([h?.score??0,b?.score??0,fitId[propFit],kinds.indexOf(iv.type?.kind?.toLowerCase?.()),
      fitId[r.fit],ctx.nameHit?.score??0,ctx.siblings||0,selectors,strings,num(iv.size),
      proofFlags(proof),num(proof?.loads),num(proof?.stores),proofOffset(proof?.offset),
      proofFlags(cache),num(cache?.loads),num(cache?.stores),proofOffset(cache?.offset),
      num(iv.readCount),num(iv.writeCount),proofOffset(iv.offset),memberFlags],at);
    return;
  }
  d.set([flag(proof!=null),flag(typeof cache==='object' && cache!==null),proofFlags(cache),
    num(cache?.loads),num(cache?.stores),proofOffset(cache?.offset),flag(cache?.offset!=null),
    num(iv.readCount),num(iv.writeCount),proofOffset(iv.offset),memberFlags,0,
    flag(ctx.vendor?.confidence==='high')],at+44);
  d.set([h && h===b ? 2 : flag(h),h?.score??0,flag(h?.exact),flag(b),b?.score??0,flag(b?.exact),fitId[propFit],
    kinds.indexOf(iv.type?.kind?.toLowerCase?.()),
    fitId[r.fit],flag(ctx.categoryHit),flag(ctx.nameHit),ctx.nameHit?.score??0,ctx.siblings||0,
    selectors,strings,flag(ctx.vendorConflict),
    num(iv.size),flag(a.getter),flag(a.setter),flag(iv.anonymous),flag(iv.conflict),proofFlags(proof),
    num(proof?.loads),num(proof?.stores),proofOffset(proof?.offset),flag(r.cxx)], at);
}
function materializeField(r,v,pointerBytes,mapAsked = false) {
  const {iv,cls,ctx,accessors:a,nameHit:h,propHit:b}=r;
  const className=cls.name, prop=iv.property, size=iv.size;
  const ev=[];
  const tier=v[27]===4 ? 'spelling' : v[27]===5 ? 'normalized' : null;
  if (v[27]) ev.push(evidence(tier && mapAsked ? 'field-name-asked' : nameCodes[v[27]] ?? askedCodes[v[27]-4],v[28],{
    name:v[43] ? prop.name : iv.name, term:v[43] ? b.term : h.term, ...(tier && {exactTier:tier}) }));
  if (b) ev.push(evidence('property-name',v[29],{name:prop.name,term:b.term,ivar:iv.name}));
  if (v[30]) ev.push(evidence(v[30]>0 ? 'type-declared':'type-conflict',1,{type:prop.type}));
  if (v[31]) ev.push(evidence(v[31]>0 ? 'type-numeric':'type-conflict',1,{type:iv.type}));
  if (v[32]) ev.push(v[32]===1 ? evidence('storage-consistent',0.6,{size,measured:false,pointerBytes})
    : evidence('size-fits',0.6,{size}));
  if (v[33]) ev.push(evidence('class-category',1,{className,category:ctx.category}));
  if (v[10]) ev.push(evidence('class-name',v[34],{className,term:ctx.nameHit.term}));
  if (v[35]) ev.push(evidence('sibling-fields',v[35],{n:ctx.siblings,className}));
  if (v[36]) ev.push(evidence('selector-match',v[36],{n:ctx.selectors,className}));
  if (v[37]) ev.push(evidence('class-string',v[37],{n:ctx.strings,className}));
  if (v[38]) ev.push(evidence(v[38]===2 ? 'third-party-class':'library-prefix-class',1,{
    className,vendor:ctx.vendor?.vendor??null,kind:ctx.vendor?.kind??null,
    via:ctx.vendor?.via??null,classes:ctx.vendor?.classes||null }));
  if (v[39]) ev.push(evidence('accessor-name',v[39],{
    getter:a.getter?.sel??null,setter:a.setter?.sel??null,className }));
  if (v[42]===1) ev.push(evidence('access-proven',1,proofDetail(r,v)));
  if (v[42]===2) ev.push(evidence('access-verified',1,{className,offset:iv.offset,size,
    provenance:iv.provenance,source:'cxx',loads:iv.readCount,stores:iv.writeCount}));
  return {evidence:ev,typeClass:typeNames[v[26]],accessors:a,verified:!!v[42],
    askedByName:!!(v[58]&1),askedBySequence:!!(v[58]&2),askedByWords:!!(v[58]&4),askedByPlural:!!(v[58]&8),
    askedByPluralSequence:!!(v[58]&16),exactTier:tier};
}
function fieldEvidence(rows, goal, opts) {
  const lookup = lookupForAutoGoal(goal);
  if (!lookup) autoWasmRequired('auto_fusion','preset');
  const result = [];
  const stride=60;
  for (let base=0; base<rows.length; base+=2048) {
    const batch=rows.slice(base,base+2048);
    const d=new Float64Array(H+stride*batch.length);
    d.set([num(opts.pointerBytes),flag(opts.legacySizeFits),flag(opts.legacyAccessVerified)]);
    for (let i=0;i<batch.length;++i) {
      const {nameHit,propHit}=batch[i];
      putField(d,H+i*stride,false,batch[i],lookup);
      if (!goal.isPreset) d[H+i*stride+57]=askedBits(nameHit,goal.text) | askedBits(propHit,goal.text)<<5 | 1024;
    }
    send(d,7,batch.length);
    for (let i=0;i<batch.length;++i) {
      result.push(materializeField(batch[i],d.subarray(H+i*stride,H+(i+1)*stride),d[0],opts.mapExactTierToAsked===true));
    }
  }
  return result;
}

// Matches FieldCode in auto_fusion.cpp. All preset observations carry a
// detail object and none currently has a source key. Resolve authority and
// calibration once per query, using the same factory as the public evidence.
const fieldCodes = [...nameCodes.slice(1),'property-name','type-declared','type-numeric','type-conflict',
  'storage-consistent','size-fits','class-category','class-name','sibling-fields','selector-match',
  'class-string','third-party-class','library-prefix-class','accessor-name','access-proven','access-verified'];
const templates = fieldCodes.map(code => evidence(code,1,{}));
const fieldInput=23, fieldSummary=20, fieldScore=H+13*W, fieldOutput=fieldSummary+fieldScore;
function fieldPacket(header, packed, points, rankOnly, read) {
  const n=packed.length/fieldInput, words=header.length+n*(rankOnly ? fieldInput : fieldOutput);
  return requireAutoBatch('auto_fusion','hex_auto_fusion',words*8,(run,buffer,ptr)=>{
    const view=new Float64Array(buffer,ptr,words);
    view.set(header);
    view.set(packed,words-packed.length);
    if (run(ptr,words*8,rankOnly ? 24 : 25,n,points)!==0) return null;
    return read(view.subarray(header.length),view[0]);
  });
}

// REG-AUTO-PRESET-FUSION (tests/wasm-auto-fusion.test.mjs). Rank all rows
// together before applying maxCandidates. A tied C++ key in the last packet
// can still win. Keep only the two native score columns until shortlisting.
function rankFields(rows,goal,opts,fuseOpts,maxCandidates) {
  const lookup=lookupForAutoGoal(goal), n=rows.length;
  if (!goal?.isPreset || !lookup) autoWasmRequired('auto_fusion','preset');
  if (!Number.isSafeInteger(maxCandidates) || maxCandidates<1 || n>116502 ||
      Math.min(n,maxCandidates)>4096) autoWasmRequired('auto_fusion','field_count');
  if (!n) return [];
  const input=fusionInput(templates,fuseOpts), points=input.points.length;
  const header=new Float64Array(H+12*fieldCodes.length+2*points);
  header.set([num(opts.pointerBytes),flag(opts.legacySizeFits),flag(opts.legacyAccessVerified),
    num(fuseOpts.candidates),num(fuseOpts.absent),num(fuseOpts.prior)]);
  writeObservations(header,H,input.rows,input.points,new Map(),new Map());
  const registry={rows:[]};
  for (const r of input.rows) registry.rows[codes.get(r.code)]=r;
  const packed=new Float64Array(n*fieldInput);
  for (let i=0;i<n;++i) putField(packed,i*fieldInput,true,rows[i],lookup);

  const order=orderPacket(rows,true,true);
  const {d}=order;
  function detailed(part) {
    // Snapshot private numeric output only. No caller-owned property
    // reads until after scratch reset. Resolve detail indices against
    // the authenticated public items below to preserve object identity.
    return fieldPacket(header,part,points,false,(view,width)=>{
      const count=part.length/fieldInput;
      const fields=view.slice(0,count*fieldSummary), scores=[];
      for (let i=0;i<count;++i) {
        const at=fields.length+i*fieldScore;
        scores.push(readFusion(view.subarray(at,at+fieldScore),registry,true));
      }
      return {fields,scores,width};
    });
  }
  // For a small query the whole input is already the shortlist. Score
  // once in input order and materialize in the native permutation.
  const all=n<=maxCandidates && n<=2048 ? detailed(packed) : null;
  if (all) {
    for (let i=0;i<n;++i) {
      d[H+9*i+1]=all.scores[i].logOdds;
      d[H+9*i+2]=all.scores[i].rawLogOdds;
    }
  } else {
    for (let base=0;base<n;base+=2048) {
      const part=packed.subarray(base*fieldInput,(base+2048)*fieldInput);
      fieldPacket(header,part,points,true,view=>{
        for (let i=0;i<part.length/fieldInput;++i) {
          const at=H+9*(base+i);
          d[at+1]=view[2*i];
          d[at+2]=view[2*i+1];
        }
        return true;
      });
    }
  }
  const sorted=orderIndices(order,maxCandidates);
  const result=[], v=new Float64Array(60);
  for (let base=0;base<sorted.length;base+=2048) {
    const ids=sorted.subarray(base,base+2048);
    let details=all;
    if (!details) {
      const part=new Float64Array(ids.length*fieldInput);
      for (let i=0;i<ids.length;++i) {
        const at=ids[i]*fieldInput;
        part.set(packed.subarray(at,at+fieldInput),i*fieldInput);
      }
      details=detailed(part);
    }
    for (let i=0;i<ids.length;++i) {
      const row=rows[ids[i]], index=all ? ids[i] : i;
      const fusion=details.scores[index], at=index*fieldSummary;
      v[10]=details.fields[at];
      v.set(details.fields.subarray(at+1,at+19),26);
      v[55]=details.fields[at+19];
      const builtEv=materializeField(row,v,details.width);
      for (const item of fusion.items) item.detail=builtEv.evidence[item.detail].detail;
      for (const reason of meta.get(fusion).reasons) reason.detail=builtEv.evidence[reason.detail].detail;
      result.push({row,builtEv,fusion});
    }
  }
  return result;
}

function finishFunctions(candidates, result, analyze, exhausted, inPassing = false, value = null, relay = false) {
  const ids=new Map(), d=new Float64Array(H+candidates.length*7);
  d.set([verdicts.indexOf(result.verdict),result.top?.fusion.logOdds??-Infinity,
    result.top?.fusion.probability??0,result.margin??0,flag(analyze),flag(exhausted)]);
  d[10]=flag(inPassing);
  d[17]=flag(relay);
  d.set([value?.key ?? 0,value?.first ? candidates.indexOf(value.first) : -1],11);
  d.set([value?.change ?? 0,value?.answer ? candidates.indexOf(value.answer) : -1,value?.label ?? 0],14);
  for (const [i,c] of candidates.entries()) {
    const addr=c.addr??c.address;
    d.set([addr==null ? 0 : intern(ids,BigInt(addr).toString()),flag(c.verified),
      c.fusion.rawLogOdds??c.fusion.logOdds,c.fusion.verified,c.fusion.probability,0,flag(c.verifications?.length)],H+i*7);
  }
  send(d,8,candidates.length);
  const missing=result.missing.slice();
  if (d[6]) missing.push('unverified-contender');
  if (d[7]) missing.push('verification-budget');
  if (d[10]) missing.push('need-text-focus');
  if (d[17]) missing.push('no-value-change');
  return { result:{...result,verdict:verdicts[d[0]],missing}, tiedVerified:d[9], named:candidates[d[13]] ?? null,
    candidates:Array.from({length:d[8]},(_,i)=>candidates[d[H+i*7+6]]) };
}
/** The places that may be the answer (REG-CONTAINER-HEAD in auto_fusion.cpp). */
function answering(list, ranked) {
  if (!list.length) return [];
  const d = new Float64Array(H + 4 * list.length);
  d[0] = flag(ranked);
  list.forEach((e, i) => d.set([e.fusion.probability, Number(e.offset),
    flag(e.objectUnknown) | flag(e.evidence.some(x => x.code === 'loc-container-head')) << 1], H + 4 * i));
  send(d, 41, list.length);
  return list.filter((_, i) => d[H + 4 * i + 3] === 1);
}
export const autoEvidence = Object.freeze({ fuse, fuseBatch, decide, answering, order, explain, stars, location:locationOperations(send),
  fieldPrior, fieldResult, narrowFields, contenders, fieldEvidence, rankFields, finishFunctions,
  score: f => meta.get(f).score, tied: f => meta.get(f).tied });

/** Index of the ranked row whose saved place may be the answer, or -1 (REG-SAVED-VALUE-FORM). */
export function savedValueRow(rows) {
  if (!rows.length) return -1;
  const data = new Float64Array(H + rows.length);
  rows.forEach((row, i) => { data[H + i] = flag(row.saved) | flag(row.form) << 1; });
  send(data, 42, rows.length);
  return data[0];
}
/** Whether the saved value is the answer, how sure, and its writers in order (REG-SAVED-VALUE-ANSWER). */
export function savedValueDecision({ others, points, named, asksForMore, known, knownPlace }, ranked, writes) {
  const data = new Float64Array(H + 2 * ranked.length + 7 * writes.length);
  data.set([+others, points ?? NaN, +named, +asksForMore, known, +knownPlace]);
  ranked.forEach((row, i) => data.set([row.score, row.place], H + 2 * i));
  const at = H + 2 * ranked.length;
  writes.forEach((w, i) => data.set([+w.first, +w.serializer, w.points ?? NaN, w.at ?? 0, w.width ?? NaN, w.access ?? i], at + 7 * i));
  send(data, 28, ranked.length, writes.length);
  const order = new Array(data[8]);
  writes.forEach((_, i) => { if (data[at + 7 * i + 6] >= 0) order[data[at + 7 * i + 6]] = i; });
  return { answer:data[6] === 1, verdict:verdicts[data[7]], order };
}
