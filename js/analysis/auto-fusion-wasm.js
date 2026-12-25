// @ts-check
import { locationOperations } from './auto-location-wasm.js';
import { lookupForAutoGoal } from '../goals.js';
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';
import { automaticEvidenceInputs, evidence, FAMILY, GROUP, EVIDENCE, ADAPTER_EVIDENCE } from '../evidence.js';

const families = Object.values(FAMILY);
const groups = [null, ...Object.values(GROUP)];
const verdicts = ['none', 'ambiguous', 'likely', 'confirmed'];
const missing = ['need-name-evidence', 'need-verification', 'need-independent-evidence',
  'need-more-evidence', 'need-separation', 'unverified-rival', 'no-name', 'verification-budget', 'unverified-contender', 'no-physical-offset', 'scope-unverified', 'no-candidate'];
// Dictionary order is the stable wire ID for a code, including when
// different factories share the same observation.
const codes = new Map([...Object.keys(EVIDENCE), ...Object.keys(ADAPTER_EVIDENCE)].sort().map((key,i) => [key,i]));
const H = 52, W = 22;
const meta = new WeakMap();
function send(data, cmd, n = 0, m = 0, read = null) {
  const size = data.byteLength;
  return requireAutoBatch('auto_fusion', 'hex_auto_fusion', size, (run, buffer, ptr) => {
    const view = new Float64Array(buffer, ptr, data.length);
    view.set(data);
    if (run(ptr, size, cmd, n, m) !== 0) return null;
    if (read) return read(view);
    data.set(view);
    return true;
  });
}
function num(x) { return typeof x === 'number' ? x : NaN; }
function intern(table, key) {
  if (typeof key !== 'string' || !key) return 0;
  if (!table.has(key)) table.set(key, table.size+1);
  return table.get(key);
}
function fusionInput(items, opts) {
  const { rows, curve } = automaticEvidenceInputs(items, opts);
  const points = Array.isArray(curve) ? curve : [];
  const n = rows.length;
  if (n > 1024 || points.length > 8192) autoWasmRequired('auto_fusion','record_size');
  return { rows, points, length:H + W*n + 2*points.length };
}
function writeFusion(d, { rows, points }, opts) {
  const n = rows.length;
  const sources = new Map(), correlated = new Map(), unknown = new Map();
  d.set([num(opts.candidates), num(opts.absent), num(opts.prior)]);
  for (let i=0;i<n;++i) {
    const r=rows[i], at=H+W*i;
    d[at]=codes.get(r.code) ?? codes.size+intern(unknown,r.code);
    d[at+1]=families.indexOf(r.family);
    d[at+2]=groups.indexOf(r.group);
    d[at+3]=Number(r.id);
    d[at+4]=Number(r.kind==='verified');
    d[at+5]=intern(sources,r.detail?.sourceKey);
    d[at+6]=intern(correlated,r.correlated);
    d[at+7]=r.lr;
    d[at+8]=num(r.strength);
    d[at+9]=r.cap;
    d[at+10]=Number(!!r.explicitLr);
    d[at+11]=Number(r.staticFactory);
    d[at+12]=num(r.tableLr);
    d[at+13]=num(r.tableCap);
    d[at+14]=num(r.requestedCap);
    d[at+21]=Number(!!r.detail);
  }
  for (const [i, pt] of points.entries()) d.set([num(pt.score), num(pt.observed)], H+W*n+2*i);
  d[50] = n;
  d[51] = points.length;
}
function fuse(items, opts = {}) {
  const input = fusionInput(items, opts);
  const d = new Float64Array(input.length);
  writeFusion(d, input, opts);
  return send(d, 0, input.rows.length, input.points.length, view => readFusion(view, input));
}

// Keep authentication and interning local to each candidate. Snapshot
// caller-owned evidence outside scratch, and publish only copied outputs.
function fuseBatch(candidates, opts = {}) {
  let packet = [], words = 0;
  function flush() {
    if (!packet.length) return;
    const data = new Float64Array(words);
    for (const {input, offset} of packet) writeFusion(data.subarray(offset, offset + input.length), input, opts);
    // Read only the private authenticated records while scratch is live.
    // Candidate setters may reenter the engine, so publish after reset.
    const results = send(data, 16, packet.length, 0, view => packet.map(({input,offset}) =>
      readFusion(view.subarray(offset, offset+input.length),input)));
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
function readFusion(d, { rows }) {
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
    const { code, family, kind, id: identifies, detail } = rows[id];
    out.items.push({ code, strength: d[at+8], lr: d[at+7], family, kind, id: identifies, detail,
      applied: d[at+11], factor: d[at+12], nth: d[at+13] });
  }
  const reasons = [];
  for (let i = 0; i < d[9]; ++i) {
    const id = d[H+W*i+16], at = H + W*id;
    const { code, family, kind } = rows[id];
    reasons.push({ code, family, kind, applied: d[at+18], count: d[at+17],
      detail: rows[d[at+20]].detail, factor: d[at+19] });
  }
  meta.set(out, { reasons, score: d[11], stars: [d[12],d[13],d[12],5], mask: d[10], unknown: d[15], tied: d[14] });
  return out;
}
function decide(list, opts = {}) {
  const [top = null, runnerUp = null] = list;
  const f = top?.fusion, details = meta.get(f);
  const d = new Float64Array(H);
  d[16] = Number(!top);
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
function order(list, field = false) {
  const keys = list.map(c => field && c.source === 'cxx' ? String(c.key ?? '') : '');
  const m = keys.reduce((bytes,key) => bytes + key.length, 0);
  const d = new Float64Array(H + list.length*9 + m);
  let pos = 0;
  for (const [i,c] of list.entries()) {
    const key = keys[i];
    d.set([Number(!!c.recallLane), c.fusion.logOdds, c.fusion.rawLogOdds, Number(!!c.askedBySpelling),
      Number(!!c.askedByIvarSpelling), Number(c.source === 'cxx'), pos, key.length], H + 9*i);
    for (let j = 0; j < key.length; ++j) d[H+list.length*9+pos++] = key.charCodeAt(j);
  }
  const copy = list.slice();
  const sorted = send(d, field ? 3 : 2, copy.length, m, view => {
    const ids = new Uint32Array((view.length-H-m)/9);
    for (let i=0;i<ids.length;++i) ids[i]=view[H+9*i+8];
    return ids;
  });
  for (let i = 0; i < list.length; ++i) list[i] = copy[sorted[i]];
  return list;
}
function explain(f, limit = 12) { return meta.get(f).reasons.slice(0, limit); }
function stars(f, verdict) { return meta.get(f).stars[verdicts.indexOf(verdict || 'none')]; }
function fieldPrior(list, universe) {
  const d = new Float64Array(H + 4*list.length);
  d[0] = universe || 0;
  for (const [i,c] of list.entries()) d.set([Number(!!c.askedByName),Number(!!c.recallLane),
    Number(!!(c.askedBySequence || c.askedByWords)),Number(c.source === 'cxx' && !!c.anonymous)], H+4*i);
  return send(d,4,list.length,0,view=>view[0]);
}
function fieldPlan(list, opts, checked, final = false) {
  const d = new Float64Array(H + 13*list.length);
  d[0] = num(opts.verifiedFamilyCap);
  for (const [i,c] of list.entries()) {
    const f = c.fusion;
    d.set([Number(!!f.verified),Number(c.physicalOffsetKnown === false)], H+13*i);
    d.set([f.logOdds,f.rawLogOdds,f.byFamily.name || 0,Number(!!c.verified),
      Number(!!checked?.has(c.key)),Number(c.offset === null),
      Number(c.context?.peripheralPurposeScope === true),f.corroborationScale,f.byFamily.verified || 0], H+13*i+4);
  }
  if (final) {
    const top=list[0].fusion, details=meta.get(top);
    d.set([details.mask,Number(opts.allowTrustedTwoGroup!==false),
      opts.hasUnverifiedNameRival==null ? -1 : Number(opts.hasUnverifiedNameRival===true),
      verdicts.indexOf(opts.maxVerdict),details.unknown,Number(opts.budgetExhausted===true),
      opts.unverifiedContenderCount || 0],6);
    d.set([top.probability,top.identifying,top.verified],16);
  }
  return send(d,final ? 20 : 5,list.length,0,view=>view.slice(0,final ? 21 : 2));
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
// The public automatic entry point accepts registered presets only. Literal
// spelling/sequence rules belong to the interactive search entry point.
const kinds = ['', 'object','pointer','cstring','class','selector','block',
  'int','uint','float','double','bool','struct','union','array'];
const typeNames = ['unknown','objc-object','pointer','primitive','struct'];
const nameCodes = ['', 'field-name-exact','field-name-strong','field-name-weak'];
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

function fieldEvidence(rows, goal, opts) {
  const lookup = lookupForAutoGoal(goal);
  if (!goal?.isPreset || !lookup) autoWasmRequired('auto_fusion','preset');
  const result = [];
  const stride=60;
  for (let base=0; base<rows.length; base+=2048) {
    const batch=rows.slice(base,base+2048);
    const d=new Float64Array(H+stride*batch.length);
    d.set([num(opts.pointerBytes),flag(opts.legacySizeFits),flag(opts.legacyAccessVerified)]);
    for (const [i,r] of batch.entries()) {
      const {iv,cls,ctx,accessors:a,nameHit:h,propHit:b}=r;
      const prop=iv.property;
      const proof=r.proof, cache=iv.precomputedProof;
      const first=Array.isArray(iv.provenance) ? iv.provenance[0] : null;
      const receiver=first?.receiver,member=first?.member;
      const memberFlags=flag(receiver) | flag(member?.accessProven===true)<<1 |
        flag(receiver?.snapshotId??member?.snapshotId)<<2 |
        textFlag(receiver?.digest)<<3 | textFlag(member?.digest)<<4;
      d.set([flag(proof!=null),flag(typeof cache==='object' && cache!==null),proofFlags(cache),
        num(cache?.loads),num(cache?.stores),proofOffset(cache?.offset),flag(cache?.offset!=null),
        num(iv.readCount),num(iv.writeCount),proofOffset(iv.offset),memberFlags,0,
        flag(ctx.vendor?.confidence==='high')],H+i*stride+44);
      const propFit=prop ? lookup.type(prop.type || iv.declaredType) : 'unknown';
      d.set([h && h===b ? 2 : flag(h),h?.score??0,flag(h?.exact),flag(b),b?.score??0,flag(b?.exact),fitId[propFit],
        kinds.indexOf(iv.type?.kind?.toLowerCase?.()),
        fitId[r.fit],flag(ctx.categoryHit),flag(ctx.nameHit),ctx.nameHit?.score??0,ctx.siblings||0,
        ctx.selectors||0,ctx.strings||0,flag(ctx.vendorConflict),
        num(iv.size),flag(a.getter),flag(a.setter),flag(iv.anonymous),flag(iv.conflict),proofFlags(proof),
        num(proof?.loads),num(proof?.stores),proofOffset(proof?.offset),flag(r.cxx)], H+i*stride);
    }
    send(d,7,batch.length);
    for (const [i,r] of batch.entries()) {
      const {iv,cls,ctx,accessors:a,nameHit:h,propHit:b}=r;
      const className=cls.name, prop=iv.property, size=iv.size;
      const v=d.subarray(H+i*stride,H+(i+1)*stride);
      const ev=[];
      if (v[27]) ev.push(evidence(nameCodes[v[27]],v[28],{
        name:v[43] ? prop.name : iv.name, term:v[43] ? b.term : h.term }));
      if (b) ev.push(evidence('property-name',v[29],{name:prop.name,term:b.term,ivar:iv.name}));
      if (v[30]) ev.push(evidence(v[30]>0 ? 'type-declared':'type-conflict',1,{type:prop.type}));
      if (v[31]) ev.push(evidence(v[31]>0 ? 'type-numeric':'type-conflict',1,{type:iv.type}));
      if (v[32]) ev.push(v[32]===1 ? evidence('storage-consistent',0.6,{size,measured:false,pointerBytes:d[0]})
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
      result.push({evidence:ev,typeClass:typeNames[v[26]],accessors:a,verified:!!v[42],
        askedByName:false,askedBySequence:false,askedByWords:false,askedByPlural:false,
        askedByPluralSequence:false,exactTier:null});
    }
  }
  return result;
}

function finishFunctions(candidates, result, analyze, exhausted) {
  const ids=new Map(), d=new Float64Array(H+candidates.length*7);
  d.set([verdicts.indexOf(result.verdict),result.top?.fusion.logOdds??-Infinity,
    result.top?.fusion.probability??0,result.margin??0,flag(analyze),flag(exhausted)]);
  for (const [i,c] of candidates.entries()) {
    const addr=c.addr??c.address;
    d.set([addr==null ? 0 : intern(ids,BigInt(addr).toString()),flag(c.verified),
      c.fusion.rawLogOdds??c.fusion.logOdds,c.fusion.verified,c.fusion.probability,0,flag(c.verifications?.length)],H+i*7);
  }
  send(d,8,candidates.length);
  const missing=result.missing.slice();
  if (d[6]) missing.push('unverified-contender');
  if (d[7]) missing.push('verification-budget');
  return { result:{...result,verdict:verdicts[d[0]],missing}, tiedVerified:d[9],
    candidates:Array.from({length:d[8]},(_,i)=>candidates[d[H+i*7+6]]) };
}
export const autoEvidence = Object.freeze({ fuse, fuseBatch, decide, order, explain, stars, location:locationOperations(send),
  fieldPrior, fieldResult, contenders, fieldEvidence, finishFunctions,
  score: f => meta.get(f).score, tied: f => meta.get(f).tied });
