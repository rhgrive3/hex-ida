// @ts-check
// Ordinary localStorage memo recovery receipts (not a primary store).
// Immutable unique intent and confirmation records remain outside legacy
// .delta.* cleanup. Confirmation is a separate append, never a rewrite.
// No automatic replay, precedence choice or record deletion.
import {recordFallback} from '../core/wasm-telemetry.js';
const PREFIX = 'hex.ordinary-memo-receipt.v1:';
const LIMIT = 2048;
// Same logical byte ceiling as ordinary notes. Actual origin quota may
// be lower; every write/readback still fails closed on native quota.
const MAX_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const size = raw => encoder.encode(raw).byteLength;
const prefix = id => PREFIX + encodeURIComponent(id) + ':';
const recordKey = (id, token) => prefix(id) + token;
const error = (code, message) => ({code,message,recoveryRequired:true});
const sameValue = (a,b) => a === b;
const stableRows = obj => Object.entries(obj || {}).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
const sameRows = (a,b) => JSON.stringify(stableRows(a)) === JSON.stringify(stableRows(b));
const validRows = o => o && typeof o==='object' && !Array.isArray(o) && Object.values(o).every(v=>typeof v==='string');
const validValue = v => v===null || typeof v==='string';
const validBeforePatch = o => o&&typeof o==='object'&&!Array.isArray(o)&&Object.values(o).every(validValue);
function compactSnapshotBefore(r){
  if(r.kind==='point')return r;
  const before=r.before,after=r.after,patch={};
  for(const key of new Set([...Object.keys(before),...Object.keys(after)]))
    if((before[key]??null)!==(after[key]??null))patch[key]=Object.hasOwn(before,key)?before[key]:null;
  return {...r,before:patch,beforeMode:'patch-from-after'};
}
function expandedBefore(r){
  if(r.beforeMode!=='patch-from-after')return r.before;
  const before={...r.after};
  for(const [key,value] of Object.entries(r.before))if(value===null)delete before[key];else before[key]=value;
  return before;
}

function validRecord(r,token) {
  return r?.v===1 && r.id===token && ['point','snapshot','clear'].includes(r.kind)
    && ['pending','confirmed'].includes(r.phase) && typeof r.writer==='string'
    && typeof r.generation==='string' && !!r.generation
    && Array.isArray(r.supersedes) && r.supersedes.every(x=>typeof x==='string'&&x!==token)
    && (r.kind==='point' ? typeof r.key==='string' && validValue(r.before) && validValue(r.after)
      : (r.beforeMode==='patch-from-after'?validBeforePatch(r.before):validRows(r.before))&&validRows(r.after));
}

function readPrimary(storage,id) {
  const raw=storage.getItem('hex.notes.'+id);
  if(raw===null) return {generation:null,cleared:false,comments:{}};
  const base=JSON.parse(raw);
  if(!base || typeof base!=='object' || (base.comments!=null&&!validRows(base.comments))) throw Error('ordinary memo base unreadable');
  return {generation:typeof base.generation==='string'?base.generation:null,cleared:base.cleared===true,comments:base.comments||{}};
}

function readPoint(storage,id,base,key) {
  if(base.cleared)return null;
  const raw=storage.getItem('hex.notes.'+id+'.delta.comments.'+encodeURIComponent(key));
  if(raw!==null){
    const row=JSON.parse(raw);
    if(row?.kind!=='comments'||row.key!==key)throw Error('ordinary memo row unreadable');
    if((row.generation??null)===base.generation){
      if(row.deleted===true)return null;
      if(typeof row.value!=='string')throw Error('ordinary memo value unreadable');
      return row.value;
    }
  }
  return Object.hasOwn(base.comments,key)?String(base.comments[key]):null;
}

/** Inspect exact records and the current ordinary canonical projection. */
export function readOrdinaryMemoJournal(storage,id) {
  const records=[];
  let bytes=0,physical=0;
  const capacity=()=>({count:records.length,physical,limit:LIMIT,bytes,maxBytes:MAX_BYTES});
  if(!storage||!id)return {records,error:null,capacity:capacity()};
  try {
    const p=prefix(id),keys=[];
    for(let i=0;i<storage.length;i++){
      const key=storage.key(i);
      if(key?.startsWith(p))keys.push(key);
    }
    if(new Set(keys).size!==keys.length)throw Error('duplicate recovery receipt keys');
    const grouped=new Map();
    for(const key of keys.sort()){
      const raw=storage.getItem(key);
      if(raw===null)throw Error('recovery receipt changed during read');
      const tokenKey=key.slice(p.length),confirmed=tokenKey.endsWith(':confirmed');
      const token=confirmed?tokenKey.slice(0,-10):tokenKey;
      const r=JSON.parse(raw);
      if(!validRecord(r,token)||r.phase!==(confirmed?'confirmed':'pending'))throw Error('invalid ordinary recovery receipt');
      bytes+=size(key)+size(raw);physical++;
      const pair=grouped.get(token)||{};
      if(pair[r.phase])throw Error('duplicate ordinary recovery record');
      pair[r.phase]={...r,before:expandedBefore(r),witness:raw,conflict:false,superseded:false};
      grouped.set(token,pair);
    }
    for(const pair of grouped.values()){
      if(pair.pending&&pair.confirmed){
        const a=JSON.parse(pair.pending.witness),b=JSON.parse(pair.confirmed.witness);
        if(JSON.stringify({...a,phase:'confirmed'})!==JSON.stringify(b))throw Error('ordinary recovery confirmation mismatch');
      }
      records.push(pair.confirmed||pair.pending);
    }
    if(!records.length)return {records,error:null,capacity:capacity()};
    const present=new Set(records.map(r=>r.id));
    const covered=new Set(records.filter(r=>r.phase==='confirmed').flatMap(r=>r.supersedes));
    const base=readPrimary(storage,id);
    const points=new Map();
    for(const record of records){
      record.superseded=covered.has(record.id);
      record.blockedBy=record.phase==='confirmed'?record.supersedes.filter(token=>present.has(token)):[];
      record.acknowledgeable=record.blockedBy.length===0;
      if(record.superseded)continue;
      if(record.phase==='pending'){record.conflict=true;continue;}
      if(record.generation!==base.generation){record.conflict=true;continue;}
      if(record.kind==='point'){
        if(!points.has(record.key))points.set(record.key,readPoint(storage,id,base,record.key));
        record.conflict=base.cleared||!sameValue(points.get(record.key),record.after);
      } else {
        record.conflict=(record.kind==='clear')!==base.cleared || !sameRows(base.comments,record.after);
      }
    }
    const mismatch=records.some(r=>!r.superseded&&r.conflict&&(r.phase==='confirmed'||r.unseenPrior||r.unseenRows?.length));
    const pending=records.some(r=>!r.superseded&&r.phase==='pending');
    const problem=mismatch ? error('ORDINARY_MEMO_JOURNAL_CONFLICT','A confirmed ordinary memo receipt differs from current browser storage.')
      : pending ? error('ORDINARY_MEMO_JOURNAL_PENDING','An ordinary memo recovery receipt is not confirmed.')
      : records.length>=LIMIT||bytes>=MAX_BYTES ? error('ORDINARY_MEMO_JOURNAL_CAPACITY','Ordinary memo recovery storage is full.') : null;
    return {records,error:problem,capacity:capacity()};
  }catch(err){
    return {records,error:error('ORDINARY_MEMO_JOURNAL_READ',err?.message||'Could not read ordinary memo recovery receipts.'),capacity:capacity()};
  }
}

/** The caller still owns the mutable canonical commit; journal admission is
 * not itself a primary save receipt. Each id is single-writer and unique. */
export function beginOrdinaryMemoReceipt(storage,id,scan,receipt) {
  if(scan.error?.code==='ORDINARY_MEMO_JOURNAL_READ')return {error:scan.error};
  const r=compactSnapshotBefore({v:1,...receipt,phase:'pending'});
  const key=recordKey(id,r.id),raw=JSON.stringify(r);
  const verifiedConsolidation=r.kind!=='point'&&scan.records.length>0&&scan.records.every(previous=>
    previous.phase==='confirmed'&&!previous.conflict&&(previous.superseded||r.supersedes.includes(previous.id)));
  const newBytes=size(key)+size(raw)+14;
  if(!validRecord(r,r.id)||newBytes>MAX_BYTES||(!verifiedConsolidation&&
      (scan.capacity.count>=LIMIT||scan.capacity.bytes+newBytes>MAX_BYTES)))
    return {error:error('ORDINARY_MEMO_JOURNAL_CAPACITY','Ordinary memo recovery storage is full.')};
  try {
    if(storage.getItem(key)!==null||storage.getItem(key+':confirmed')!==null)throw Error('recovery receipt identity already exists');
    storage.setItem(key,raw);
    if(storage.getItem(key)!==raw)throw Error('recovery receipt could not be verified');
    return {key,raw,record:r};
  }catch(err){
    return {error:error('ORDINARY_MEMO_JOURNAL_CAPACITY',err?.message||'Could not preserve ordinary memo recovery receipt.')};
  }
}

export function confirmOrdinaryMemoReceipt(storage,ticket) {
  try {
    if(!ticket || storage.getItem(ticket.key)!==ticket.raw)return false;
    const key=ticket.key+':confirmed',raw=JSON.stringify({...ticket.record,phase:'confirmed'});
    if(storage.getItem(key)!==null)return false;
    storage.setItem(key,raw);
    if(storage.getItem(key)!==raw)return false;
    // Confirmation contains the whole exact intent. The now redundant
    // intent can be retired only after this separate immutable append is
    // verified; a failed removal leaves both copies.
    try {if(storage.getItem(ticket.key)===ticket.raw)storage.removeItem(ticket.key);}
    catch(error){recordFallback('ordinary-memo-journal:retire-confirmed-intent',error);}
    return storage.getItem(key)===raw;
  }catch{return false;}
}

export function ackOrdinaryMemoReceipt(storage,id,token,witness) {
  try {
    const key=recordKey(id,token),confirmedKey=key+':confirmed';
    if(typeof witness!=='string')return false;
    const record=JSON.parse(witness);
    if(!validRecord(record,token))return false;
    if(record.phase==='pending'){
      if(storage.getItem(confirmedKey)!==null||storage.getItem(key)!==witness)return false;
      // A concurrent confirmation is a distinct immutable key. It cannot
      // be erased by acknowledging the older pending intent.
      storage.removeItem(key);
      return storage.getItem(key)===null&&storage.getItem(confirmedKey)===null;
    }
    if(storage.getItem(confirmedKey)!==witness)return false;
    // A superseder remains as evidence while its predecessors exist.
    // Acknowledging it first would resurrect already covered history.
    for(const prior of record.supersedes){
      const previous=recordKey(id,prior);
      if(storage.getItem(previous)!==null||storage.getItem(previous+':confirmed')!==null)return false;
    }
    const pending=storage.getItem(key);
    if(pending!==null&&JSON.stringify({...JSON.parse(pending),phase:'confirmed'})!==witness)return false;
    if(pending!==null)storage.removeItem(key);
    if(storage.getItem(key)!==null)return false;
    storage.removeItem(confirmedKey);
    return storage.getItem(confirmedKey)===null;
  }catch{return false;}
}

// Retire only confirmed redundant receipts reachable from a currently
// matching confirmed successor. Each predecessor must have no extant
// dependencies before removal, and ackOrdinaryMemoReceipt verifies exact
// immutable bytes and prohibits deleting a superseder before its ancestors.
// Pending/unobserved/conflicting records are never retired automatically.
export function retireSupersededOrdinaryMemoReceipts(storage,id,scan) {
  if(scan.error?.code==='ORDINARY_MEMO_JOURNAL_READ')return;
  const byId=new Map(scan.records.map(r=>[r.id,r])), proven=new Set();
  const visit=r=>{
    if(!r||r.phase!=='confirmed'||r.beforeIncomplete)return;
    for(const token of r.supersedes){
      const previous=byId.get(token);
      if(previous?.phase!=='confirmed'||proven.has(token))continue;
      proven.add(token);visit(previous);
    }
  };
  for(const record of scan.records)if(!record.superseded&&!record.conflict&&record.phase==='confirmed')visit(record);
  // DFS insertion above records ancestors after their children; retire
  // oldest first. Exact dependency checking also protects shared branches.
  for(const token of [...proven].reverse()){
    const record=byId.get(token);
    if(record?.superseded&&!record.conflict)ackOrdinaryMemoReceipt(storage,id,token,record.witness);
  }
}

export function ordinaryMemoJournalKey(id,key) {return typeof key==='string'&&key.startsWith(prefix(id));}
export function readOrdinaryMemoPoint(storage,id,key) {return readPoint(storage,id,readPrimary(storage,id),key);}
