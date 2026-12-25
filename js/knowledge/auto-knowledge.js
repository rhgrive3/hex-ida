// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { assertFingerprintCompatible, fingerprintFunctions, FUNCTION_FINGERPRINT_VERSION } from '../fingerprint/index.js';

const statuses = [null,'user-confirmed','debugger-confirmed','metadata-confirmed'];
const identities = ['unrelated','exact','normalized-identical','semantic-equivalent','probable-same','similar'];
const signals = ['normalized-bytes','byte-similarity','instruction-sequence','instruction-bag','normalized-operands',
  'normalized-operand-bag','semantic-ir','cfg-shape','basic-blocks','strings','imports','calls','constants','field-shape',
  'objc-profile','swift-profile','runtime-metadata','size','exact-bytes'];

function run(stage, values, count, extra = [], ids = 0) {
  const size = values.byteLength+4*(extra.length+ids);
  return requireAutoBatch('auto_knowledge','hex_auto_knowledge',size,(call,buffer,ptr) => {
    const data = new Float64Array(buffer,ptr,values.length);
    data.set(values);
    new Uint32Array(buffer,ptr+values.byteLength,extra.length).set(extra);
    const code = call(ptr,size,stage,count,extra.length,ids);
    if (code<0) return null;
    values.set(data);
    return code;
  });
}
export function recognitionPlan(max, limit, total) {
  const d = new Float64Array(8);
  d.set([typeof max==='number' ? max : NaN, typeof limit==='number' ? limit : NaN, total]);
  run(4,d,0);
  return {count:d[0],limit:d[1],covered:!!d[3],knowledgeComplete:!!d[4]};
}

export function recognitionTotals(hits) {
  const d = new Float64Array(8);
  run(5,d,hits.length,hits);
  return [d[0],d[1]];
}
function symbols() {
  const ids = new Map();
  const id = v => {
    if (!ids.has(v)) ids.set(v,ids.size+1);
    return ids.get(v);
  };
  return {id,token:v => v ? id(v) : 0,ids};
}

export function canonical(fp) {
  assertFingerprintCompatible(fp);
  if (fp?.schema==='hex.function-fingerprint' && fp.version===FUNCTION_FINGERPRINT_VERSION) return fp;
  return fingerprintFunctions([fp],true)[0];
}

// IndexedDB supplies indexed records in cursor order. Memory storage has
// the same preference for strong matches over comparably sized functions.
export function coarse(fp, records, limit) {
  const {token} = symbols();
  const input = f => [f?.size,token(f?.normalizedBytesHash || f?.normalizedByteHash),
    token(f?.semanticHash),token(f?.instructionSequenceHash)];
  const pool = [null,[],[]];
  let state = new Float64Array(8);
  state[0]=1;
  state[6]=limit;
  for (let base=0;base<records.length;base+=8192) {
    const slice=records.slice(base,base+8192);
    const d=new Float64Array(8+4*slice.length);
    d.set(input(fp));
    d.set(state.subarray(4,7),4);
    slice.forEach((r,i) => d.set(input(r.fingerprint),8+4*i));
    run(6,d,slice.length);
    for (const [i,r] of slice.entries()) {
      const kind=d[8+4*i];
      if (kind) pool[kind].push(r);
    }
    state=d;
  }
  return {records:pool[state[0]],truncated:!!state[2]};
}
export function sizeMatch(size, other) {
  const d=new Float64Array(12);
  d[0]=size;
  d[8]=other;
  run(0,d,1);
  return !!d[8];
}
export function rejected(input, record, address) {
  const {token} = symbols(), fp = input.fingerprint;
  const d=Float64Array.of(token(input.candidateName), token(input.candidateIdentity), token(fp.hash),
    token(fp.normalizedBytesHash), token(fp.semanticHash), fp.size, token(input.sourceBinaryHash), token(address),
    token(record.candidateName),token(record.candidateIdentity),token(record.targetHash),
    token(record.targetNormalizedBytesHash),token(record.targetSemanticHash),record.targetSize,
    token(record.sourceBinaryHash==='unknown' ? null : record.sourceBinaryHash),token(record.targetAddress));
  return !!run(3,d,1);
}
function profile(obj) {
  const out=[];
  for (const [key,value] of Object.entries(obj || {})) {
    if (Array.isArray(value)) for (const v of value) out.push(key+':'+v);
    else if (value!=null && String(value).length) out.push(key+':'+value);
  }
  return out;
}
function status(value) {
  const i=statuses.indexOf(value);
  return i>0 ? i : 4;
}

// Transfer primitive identity IDs instead of comparing hashes as numbers.
// Byte samples retain sequence order. WASM deduplicates set-like columns.
function compare(fp, records) {
  const {id,token,ids} = symbols(), stream = [];
  const data = new Float64Array(8+22*(1+records.length));
  function encode(f,i,record) {
    const cfg=f.cfg || {};
    data.set([token(f.architecture==='unknown'?null:f.architecture),f.size,token(f.exactBytesHash),
      token(f.normalizedBytesHash),token(f.instructionSequenceHash),token(f.instructionBagHash),
      token(f.normalizedOperandsHash),token(f.normalizedOperandBagHash),token(f.semanticHash),
      f.relocationNormalization?.confidence ?? 1,cfg.blocks,cfg.edges,cfg.exits,cfg.loops,cfg.calls,
      typeof record?.confidence==='number' ? record.confidence : NaN,status(record?.confirmation)],8+22*i);
    for (const set of [f.byteSample,f.basicBlockHashes,f.strings,f.imports,f.calls,f.constants,
      f.fieldAccessShape,profile(f.objc),profile(f.swift),f.runtimeMetadata]) {
      stream.push(set?.length || 0);
      for (const value of set || []) stream.push(id(value));
    }
  }
  encode(fp,0,null);
  records.forEach((r,i) => encode(canonical(r.fingerprint),i+1,r));
  run(1,data,records.length+1,stream,ids.size+1);
  const out=[];
  for (let i=0;i<records.length;++i) {
    const at=8+22*(i+1);
    if (!data[at+21]) continue;
    out.push({record:records[i],confidence:data[at],identity:identities[data[at+1]],
      reasons:Array.from(data.subarray(at+3,at+3+data[at+2]),key=>signals[key])});
  }
  return out;
}

export async function propagate(fp, records, options, check, clone) {
  const matches=[];
  for (let i=0;i<records.length;i+=128) {
    const hits = compare(fp,records.slice(i,i+128));
    for (const hit of hits) if (!await check(hit.record,rejected)) {
      matches.push({...hit,record:clone(hit.record)});
    }
  }
  const d=new Float64Array(8+matches.length*5);
  d.set([options.threshold ?? .84,options.ambiguityWindow ?? .035,+!!records.truncated]);
  matches.forEach((m,i) => d.set([m.confidence,m.record.updatedAt,identities.indexOf(m.identity),
    status(m.record.confirmation)],8+5*i));
  run(2,d,matches.length);
  const selected=Array.from({length:d[3]},(_,i) => matches[d[12+5*i]]);
  const first=selected[0];
  if (d[0]) {
    const {id,names,roles,types,comments,semanticLabels,fieldInterpretations}=first.record;
    return {propagated:true,confidence:first.confidence,sourceId:id,
      confirmation:d[4]?'high-confidence-inferred':'weak-inferred',
      candidate:{names,roles,types,comments,semanticLabels,fieldInterpretations},evidence:first.reasons};
  }
  return {propagated:false,matched:false,ambiguous:!!d[1],truncated:!!d[2],confidence:first?.confidence ?? 0,
    ...(first ? {knowledge:null,reasons:first.reasons} : {}),
    candidates:selected.map(({record,confidence,identity,reasons}) => ({
      id:record.id,names:record.names,roles:record.roles,confirmation:record.confirmation,confidence,identity,reasons,
    }))};
}
