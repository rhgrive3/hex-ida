/*
 * 自分で付けた名前とメモ（IDA でいう Rename / Comment）。
 *
 * 解析でいちばん効くのは、じつは高度なアルゴリズムではなく
 * 「分かったことにその場で名前を付ける」ことです。sub_1004A2C0 のままだと
 * 10 分後にはもう何だったか忘れますが、`ダメージ計算` と付けておけば
 * 呼び出し元の一覧を見るだけで流れが読めます。
 *
 * ここに置くもの:
 *   - 関数やアドレスに付けた名前   nameOf(addr) / setName(addr, name)
 *   - 行に書いたメモ               comment(addr) / setComment(addr, text)
 *   - 関数の中の変数の呼び名       varName(func, key) / setVarName(...)
 *   - 引数・戻り値に決めた型       typeOf(func, key) / setType(...)
 *
 * 保存先はブラウザの IndexedDB（利用不可環境では localStorage）で、ファイルごとに分かれています
 * （内容fingerprint・active slice UUID/archで見分ける）。どこにも送信しません。
 */

import { isPseudocodeVarName } from './decompiler/ida-style-lines.js';
import { asByteSource } from './binary/source.js';
import { hashByteSource, sha256TreeByteSource } from './platform/hash.js';
import {
  MAX_PROJECT_BYTES,
  MAX_NAME_LENGTH,
  MAX_COMMENT_LENGTH,
  MAX_TYPE_LENGTH,
} from './project/limits.js';
import { recordFallback } from './core/wasm-telemetry.js';
// REG-ORDINARY-MEMO-JOURNAL: synchronous NoteStore fallback operations own
// this private receipt helper. Keep its namespace local and avoid another
// eager startup module (#2622: tests/issue-2622-startup-module-graph.mjs).
const {
  readOrdinaryMemoJournal, beginOrdinaryMemoReceipt, confirmOrdinaryMemoReceipt,
  ackOrdinaryMemoReceipt, ordinaryMemoJournalKey, readOrdinaryMemoPoint, retireSupersededOrdinaryMemoReceipts,
} = (() => {
  // Ordinary localStorage memo recovery receipts (not a primary store).
  // Immutable unique intent and confirmation records remain outside legacy
  // .delta.* cleanup. Confirmation is a separate append, never a rewrite.
  // No automatic replay, precedence choice or record deletion.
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
  function readOrdinaryMemoJournal(storage,id) {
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
  function beginOrdinaryMemoReceipt(storage,id,scan,receipt) {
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

  function confirmOrdinaryMemoReceipt(storage,ticket) {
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

  function ackOrdinaryMemoReceipt(storage,id,token,witness) {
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
  function retireSupersededOrdinaryMemoReceipts(storage,id,scan) {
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

  function ordinaryMemoJournalKey(id,key) {return typeof key==='string'&&key.startsWith(prefix(id));}
  function readOrdinaryMemoPoint(storage,id,key) {return readPoint(storage,id,readPrimary(storage,id),key);}
  return {
    readOrdinaryMemoJournal, beginOrdinaryMemoReceipt, confirmOrdinaryMemoReceipt,
    ackOrdinaryMemoReceipt, ordinaryMemoJournalKey, readOrdinaryMemoPoint, retireSupersededOrdinaryMemoReceipts,
  };
})();
// Maintain the existing direct receipt contract test on these helpers.
export { beginOrdinaryMemoReceipt, confirmOrdinaryMemoReceipt, readOrdinaryMemoJournal };

// Both the history picker and one-step Undo must use the same ordering.
export function typeBeforeEdit(edit, type, revision) {
  if (!type) return false;
  if (!edit) return true;
  if (typeof type._seq === 'number' && typeof edit._seq === 'number') return type._seq >= edit._seq;
  if (edit._typeTxRevisionAtRecord != null && typeof revision === 'number') return revision > edit._typeTxRevisionAtRecord;
  return Number(type.committedAt ?? type.startedAt ?? 0) > Number(edit._ts ?? 0);
}

const PREFIX = 'hex.notes.';
const LEGACY_RECOVERY_PREFIX = 'hex.notes-migration-recovery.v1:';
const LEGACY_MEMO_RETAINED_PREFIX = 'hex.notes-migration-retained.v1:';
export const MAX_NOTES_BYTES = MAX_PROJECT_BYTES;   // 16 MiB（MAX_PROJECT_BYTES と統一）
export { MAX_NAME_LENGTH, MAX_COMMENT_LENGTH, MAX_TYPE_LENGTH };
const SYNC_CHANNEL_NAME = 'hex.notes.sync.v1';
const NOTE_KEY_CACHE = new WeakMap(); // File/ByteSource -> resolved slice identities
const SNAPSHOT_MISSING = 'missing';
const SNAPSHOT_VALID = 'valid';
const SNAPSHOT_TOMBSTONE = 'tombstone';
const SNAPSHOT_INVALID = 'invalid';
const SNAPSHOT_UNAVAILABLE = 'unavailable';
const STORE_KINDS = ['names', 'comments', 'vars', 'types'];
let noteGenerationCounter = 0;

function safeLocalStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Opaque identity for one committed base snapshot and its delta overlay. */
function nextNoteGeneration() {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  } catch { recordFallback('names:catch_L53'); /* deterministic fallback below keeps old browsers usable */ }
  noteGenerationCounter += 1;
  return `${Date.now().toString(36)}-${noteGenerationCounter.toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function normalizeSaveError(error, fallbackCode = 'IDB_ERROR') {
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code) {
    return {
      code: error.code,
      message: error.message || String(error),
      ...(error.cause ? { cause: error.cause } : {}),
    };
  }
  const code = error?.name === 'QuotaExceededError' ? 'QUOTA_EXCEEDED' : (error?.name || fallbackCode);
  return {
    code,
    message: error?.message || String(error || ''),
  };
}

function iterEntries(source) {
  if (!source) return [];
  if (source instanceof Map) return source.entries();
  if (Array.isArray(source)) return source;
  if (typeof source === 'object') return Object.entries(source);
  return [];
}

/** BigInt でも Number でも同じ鍵になるように、10 進の文字列にそろえる。 */
function key(addr) {
  if (addr == null) return '';
  if (typeof addr === 'bigint') return addr.toString();
  if (typeof addr === 'number') {
    if (!Number.isSafeInteger(addr)) return '';
    return BigInt(addr).toString();
  }
  if (typeof addr === 'string') {
    // Decimal/hex strings are exact identities and must not pass through
    // Number, which silently rounds > 2^53 addresses into each other (#5909).
    const text = addr.trim();
    if (!text) return '';
    try {
      if (/^-?(?:0x[0-9a-f]+|\d+)$/i.test(text)) {
        const negative = text.startsWith('-');
        const parsed = BigInt(negative ? text.slice(1) : text);
        return (negative ? -parsed : parsed).toString();
      }
    } catch { recordFallback('names:catch_L100'); /* fall through: not an address */ }
    return '';
  }
  return '';
}

/**
 * このファイルを見分けるための鍵。
 * 同じアプリを開き直したら、前に付けた名前がそのまま戻ってくる。
 */
/**
 * 旧版（fingerprint導入前）が使っていた鍵。
 * 2026-08-13以前の版は active slice を区別せず、
 * name|size|最初に見つかったUUID だけで保存していた。
 * 新形式へ一度だけコピーするために正確な旧式を残しておく。
 */
export function legacyNoteKeyFor(file, fileInfo, _sliceIndex = null) {
  const parts=[];
  if (file?.name) parts.push(file.name);
  if (file?.size != null) parts.push(String(file.size));
  const slices=fileInfo?.slices || [];
  const firstWithUuid=slices.find((entry)=>entry?.info?.uuid);
  if (firstWithUuid?.info?.uuid) parts.push(firstWithUuid.info.uuid);
  return parts.length ? parts.join('|') : null;
}

export function canonicalLegacyNoteSliceIndex(fileInfo) {
  const slices=fileInfo?.slices || [];
  if (!slices.length) return -1;
  let index=slices.findIndex((entry)=>entry?.info?.isArm64);
  if (index < 0) index=slices.findIndex((entry)=>entry?.info);
  return index;
}

export function legacyNoteKeyForSlice(file, fileInfo, sliceIndex) {
  return canonicalLegacyNoteSliceIndex(fileInfo) === sliceIndex
    ? legacyNoteKeyFor(file, fileInfo)
    : null;
}

export async function legacyV2NoteKeyFor(file, fileInfo, sliceIndex) {
  if (!file) return null;
  const slices = fileInfo && fileInfo.slices || [];
  const slice = Number.isInteger(sliceIndex) && sliceIndex >= 0 ? slices[sliceIndex] : null;
  const info = slice && slice.info;
  const identity = [
    'v2', String(file.size == null ? 0 : file.size),
    info && info.uuid || '', info && info.cpu || '', info && info.cpuSub || '',
    slice && slice.offset != null ? slice.offset.toString() : '',
  ].join('|');
  const chunk = 64 * 1024;
  const size = Number(file.size || 0);
  const starts = Array.from(new Set([0, Math.max(0, Math.floor(size / 2) - Math.floor(chunk / 2)), Math.max(0, size - chunk)]));
  const pieces = [new TextEncoder().encode(identity)];
  for (const sampleStart of starts) {
    const bytes = new Uint8Array(await file.slice(sampleStart, Math.min(size, sampleStart + chunk)).arrayBuffer());
    pieces.push(bytes);
  }
  const total = pieces.reduce((n, piece) => n + piece.length, 0);
  const input = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) { input.set(piece, at); at += piece.length; }
  let digest;
  if (globalThis.crypto && globalThis.crypto.subtle) {
    digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', input));
  } else {
    let h = 2166136261;
    for (const b of input) { h ^= b; h = Math.imul(h, 16777619); }
    digest = Uint8Array.from([(h >>> 24) & 255, (h >>> 16) & 255, (h >>> 8) & 255, h & 255]);
  }
  return identity + '|sha256:' + Array.from(digest).map((b) => b.toString(16).padStart(2, '0')).join('');
}


function noteSliceIdentityParts(file, fileInfo, sliceIndex) {
  if (!file) return null;
  const source = asByteSource(file);
  const slices = fileInfo && fileInfo.slices || [];
  const slice = Number.isInteger(sliceIndex) && sliceIndex >= 0 ? slices[sliceIndex] : null;
  const info = slice && slice.info;
  let sliceOffset = null, sliceSize = null;
  if (slice && slice.offset != null && slice.size != null) {
    try {
      const offset = BigInt(slice.offset), size = BigInt(slice.size);
      if (offset >= 0n && size >= 0n && offset <= source.size && size <= source.size - offset) {
        sliceOffset = offset; sliceSize = size;
      }
    } catch { recordFallback('names:catch_L187'); /* invalid coordinates remain explicitly unbound */ }
  }
  return {
    sourceSize:source.size.toString(),
    uuid:info && info.uuid || '',
    cpu:info && info.cpu || '',
    cpuSub:info && info.cpuSub || '',
    architecture:info && (info.architecture || info.arch) || slice?.capability?.architecture || '',
    sliceOffset:sliceOffset == null ? '' : sliceOffset.toString(),
    sliceSize:sliceSize == null ? '' : sliceSize.toString(),
  };
}

function isLegacyV3DigestKey(value) {
  // v1 tree identities and the pre-WebCrypto FNV fallback are the only
  // historical digest namespaces this migration boundary may recover when a
  // current digest was computed but has not yet been persisted.
  return /(?:^|\|)(?:sha256tree:v1|fnv1a64):/.test(value);
}

/** Exact note namespace without a second full traversal of the active slice. */
export function noteKeyFromBinaryId(file, fileInfo, sliceIndex, binaryId) {
  if (typeof binaryId !== 'string' || !binaryId.trim()) throw new TypeError('note-binary-id-required');
  const p = noteSliceIdentityParts(file, fileInfo, sliceIndex);
  if (!p) return null;
  return ['v4', binaryId.trim(), p.sourceSize, p.uuid, p.cpu, p.cpuSub, p.architecture, p.sliceOffset, p.sliceSize].join('|');
}

/**
 * Locate an already-persisted v3 namespace by its cheap identity prefix.  The
 * expensive sha256tree suffix is already part of the localStorage key, so
 * migration does not need to recompute it.
 */
export function findLegacyV3NoteKey(file, fileInfo, sliceIndex, storage = safeLocalStorage()) {
  if (!storage || !file) return null;
  const p = noteSliceIdentityParts(file, fileInfo, sliceIndex);
  if (!p) return null;
  const identity = ['v3', p.sourceSize, p.uuid, p.cpu, p.cpuSub, p.sliceOffset, p.sliceSize].join('|');
  const prefix = PREFIX + identity + '|';
  try {
    const matches = new Set();
    for (let i = 0; i < storage.length; i++) {
      const candidate = storage.key(i);
      if (typeof candidate !== 'string' || !candidate.startsWith(prefix)) continue;
      if (candidate.includes('.delta.', prefix.length)) continue;
      matches.add(candidate.slice(PREFIX.length));
    }
    const cacheable = (typeof file === 'object' && file !== null) || typeof file === 'function';
    const cachedKey = cacheable ? NOTE_KEY_CACHE.get(file)?.get(identity) : null;
    if (cachedKey) {
      if (matches.has(cachedKey)) return cachedKey;
      // A current v2 key in the in-memory cache must not hide the one old v1
      // namespace that still needs migration.  Require a single explicitly
      // recognized legacy digest so a stale/ambiguous namespace remains
      // conservative.
      if (matches.size === 1) {
        const [legacy] = matches;
        if (isLegacyV3DigestKey(legacy)) return legacy;
      }
      return null;
    }
    if (matches.size === 1) {
      return matches.values().next().value;
    }
    return null;
  } catch { return null; }
}

export async function noteKeyFor(file, fileInfo, sliceIndex, options = {}) {
  if (!file) return null;
  const slices = fileInfo && fileInfo.slices || [];
  const slice = Number.isInteger(sliceIndex) && sliceIndex >= 0 ? slices[sliceIndex] : null;
  const info = slice && slice.info;
  const source = asByteSource(file);
  let content = source;
  let sliceOffset = null;
  let sliceSize = null;
  if (slice && slice.offset != null && slice.size != null) {
    try {
      sliceOffset = BigInt(slice.offset);
      sliceSize = BigInt(slice.size);
      if (sliceOffset >= 0n && sliceSize >= 0n && sliceOffset <= source.size && sliceSize <= source.size - sliceOffset) {
        content = source.subrange(sliceOffset, sliceSize);
      } else { sliceOffset = null; sliceSize = null; }
    } catch { sliceOffset = null; sliceSize = null; }
  }
  const identity = [
    'v3', source.size.toString(),
    info && info.uuid || '', info && info.cpu || '', info && info.cpuSub || '',
    sliceOffset == null ? '' : sliceOffset.toString(),
    sliceSize == null ? '' : sliceSize.toString(),
  ].join('|');
  const cacheable = (typeof file === 'object' && file !== null) || typeof file === 'function';
  let cache = cacheable ? NOTE_KEY_CACHE.get(file) : null;
  if (cache?.has(identity)) return cache.get(identity);
  if (options.signal?.aborted) {
    const error=new Error('note identity cancelled'); error.name='AbortError'; error.code='ABORT_ERR'; throw error;
  }
  let digest;
  try {
    digest = await sha256TreeByteSource(content, { signal:options.signal, onProgress:options.onProgress });
  } catch (error) {
    if (error?.code !== 'SHA256_UNAVAILABLE') throw error;
    digest = await hashByteSource(content, { signal:options.signal, onProgress:options.onProgress });
  }
  const result = identity + '|' + digest;
  if (cacheable) {
    if (!cache) { cache=new Map(); NOTE_KEY_CACHE.set(file,cache); }
    cache.set(identity,result);
  }
  return result;
}

function copyStructs(structs) {
  if (!structs.length) return [];
  return typeof structuredClone === 'function' ? structuredClone(structs) : JSON.parse(JSON.stringify(structs));
}

export class NoteStore {
  constructor(id, legacyIds = [], options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.id = id || null;
    this.legacyIds = Array.from(new Set((legacyIds || []).filter((x) => x && x !== this.id)));
    this._maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_NOTES_BYTES;
    this._hasCustomStorage = Object.prototype.hasOwnProperty.call(opts, 'storage');
    this._customStorage = this._hasCustomStorage ? opts.storage : null;
    this._windowObj = Object.prototype.hasOwnProperty.call(opts, 'windowObj')
      ? opts.windowObj
      : (typeof window !== 'undefined' ? window : null);
    // REG-EPHEMERAL-NOTES (tests/audit-review-bugfixes.test.mjs): ?ephemeral=1
    // commits edits and project imports to the live maps without storage or sync.
    // A missing backend in a normal session must still report STORAGE_ERROR.
    this.memoryOnly = opts.memoryOnly === true;
    this._idb = this.memoryOnly ? null : opts.idb || null;
    this._useIdb = Boolean(this._idb && this.id);
    this._enableSync = !this.memoryOnly && opts.enableSync !== false && Boolean(this.id);
    this._tabId = nextNoteGeneration();
    this._revCounter = 0;
    this._remoteVisibleRevision = 0;
    this._idbRevision = 0;
    this._confirmedMissingPrimary = false;
    this._authoritativeNotes = false;
    this._restoringMirror = false;
    this._ownSeedReceipt = null;
    this._durableOwnSeedNames = new Set();
    this._deferredSnapshot = 0;
    this._fullNoteReadFailed = false;
    this._mirrorRefreshRequired = false;
    this._mirrorSeedFailed = false;
    this._awaitingDelta = 'awaitingDelta' in opts && typeof opts.awaitingDelta === 'function' ? opts.awaitingDelta : null;
    this._pendingProjectMirror = null;
    this._mirrorSaveError = null;
    this._commentRevisions = new Map();
    this._commentReceipts = new WeakMap();
    this._commentClearEpoch = 0;
    this._commentFenceRevision = 0;
    this._commentViewRevision = 0;
    this._commentCanonical = new Map();
    this._commentClearTicket = null;
    this._noteReplacePending = 0;
    this._idbPendingWrites = 0;
    this._pendingVarHistory = new Set();
    this._hydrateSeq = 0;
    this._localDirty = new Map();
    this._typeWrites = new WeakSet(); // marked type rows with a write under way
    this._pingKey = this.id ? `${PREFIX}ping.${this.id}` : null;
    this._disposed = false;
    /** @type {Promise<boolean | void>} Serialized write receipts; the initial queue has no receipt. */
    this._idbQueue = Promise.resolve();
    this._channel = null;
    this._ownsChannel = false;
    this._onStorage = null;
    this._onBroadcast = null;
    this.onSaveError = typeof opts.onSaveError === 'function' ? opts.onSaveError : null;
    this.onSaveSuccess = typeof opts.onSaveSuccess === 'function' ? opts.onSaveSuccess : null;
    this.migratedFrom = null;
    this.legacyCandidate = null;
    this._legacyCandidateSourceRaw=null;
    this._legacyCandidateMemoSnapshot=null;
    this._ordinaryLegacyImportWitness=null;
    this.lastSaveError = null;
    this.lastMutationSaved = true;
    this._legacyMigrationRecoveryError = null;
    this._legacyMigrationSourceWasSeeded = false;
    this._skipOrdinaryMemoJournal = 'skipOrdinaryMemoJournal' in opts && opts.skipOrdinaryMemoJournal === true;
    this._ordinaryMemoRecoveryError = null;
    this._ordinaryMemoRecoveryPublishedCode = null;
    this._ordinaryMemoJournalWriteError = null;
    this._ordinaryMemoNeedsLegacyReload = false;
    this._ordinaryMemoAdoptedRecovery = null;
    this._snapshotBytes = 0;
    this._snapshotState = SNAPSHOT_MISSING;
    this._snapshotLoadError = null;
    this._snapshotGeneration = null;
    this._deltaBytes = new Map();
    this._deltaTotalBytes = 0;
    this._deltaScanComplete = true;
    this._unreadableDeltaKeys = new Set();
    this._cleanupPending = false;
    this._deltaPrefix = this.id ? `${PREFIX}${this.id}.delta.` : null;
    this.names = new Map();      // addr -> 名前
    this.comments = new Map();   // addr -> メモ
    this.vars = new Map();       // 'func:key' -> 呼び名
    this.types = new Map();      // 'func:key' -> 型
    this.structs = [];           // 自分で作った構造体（types.js が読む）
    this.dirty = false;
    this.onChange = null;
    this._listeners = new Set();
    this.load();
    if (!this._skipOrdinaryMemoJournal && !this.memoryOnly) {
      const initialRecovery=this._refreshOrdinaryMemoJournal(false);
      // App explicitly synchronizes the initial current attachment status.
      this._ordinaryMemoRecoveryPublishedCode=initialRecovery.error?.code??null;
    }
    this._legacyRows = this.count > 0 || this.structs.length > 0;
    // REG-NOTES-CLEAR-BASE (#10282, tests/notes-idb.test.mjs): a delta
    // or merged write receipt advances _idbRevision without refreshing
    // untouched local rows. Only a full snapshot can advance their base.
    /** @type {{revision: number, structs: object[], error?: ReturnType<typeof normalizeSaveError>}} */
    this._idbSnapshot = { revision: 0, structs: this._useIdb ? copyStructs(this.structs) : [] };
    this._setupSync(opts.broadcastChannel || null);
  }

  _storage() {
    if (this.memoryOnly) return null;
    if (this._hasCustomStorage) return this._customStorage;
    return safeLocalStorage();
  }

  _setupSync(providedChannel) {
    if (!this._enableSync || !this.id) return;
    if (this._windowObj && typeof this._windowObj.addEventListener === 'function') {
      this._onStorage = (event) => this._handleStorageEvent(event);
      try { this._windowObj.addEventListener('storage', this._onStorage); }
      catch { this._onStorage = null; }
    }
    if (providedChannel) {
      this._channel = providedChannel;
      this._ownsChannel = false;
    } else if (typeof globalThis.BroadcastChannel === 'function') {
      try {
        this._channel = new globalThis.BroadcastChannel(SYNC_CHANNEL_NAME);
        this._channel.unref?.();
        this._ownsChannel = true;
      } catch {
        this._channel = null;
        this._ownsChannel = false;
      }
    }
    if (this._channel) {
      this._onBroadcast = (event) => this._handleBroadcastMessage(event?.data ?? event);
      if (typeof this._channel.addEventListener === 'function') {
        this._channel.addEventListener('message', this._onBroadcast);
      } else {
        this._channel.onmessage = this._onBroadcast;
      }
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._durableOwnSeedNames.clear();
    this._ownSeedReceipt = null;
    if (this._windowObj && this._onStorage && typeof this._windowObj.removeEventListener === 'function') {
      try { this._windowObj.removeEventListener('storage', this._onStorage); } catch { recordFallback('names:catch_L394'); /* ignore */ }
    }
    if (this._channel) {
      if (this._onBroadcast && typeof this._channel.removeEventListener === 'function') {
        try { this._channel.removeEventListener('message', this._onBroadcast); } catch { recordFallback('names:catch_L398'); /* ignore */ }
      } else if (this._channel.onmessage === this._onBroadcast) {
        try { this._channel.onmessage = null; } catch { recordFallback('names:catch_L400'); /* ignore */ }
      }
      if (this._ownsChannel && typeof this._channel.close === 'function') {
        try { this._channel.close(); } catch { recordFallback('names:catch_L403'); /* ignore */ }
      }
    }
    this._onStorage = null;
    this._onBroadcast = null;
    this._channel = null;
    this._ownsChannel = false;
  }

  setOnChange(fn) {
    this.onChange = typeof fn === 'function' ? fn : null;
  }

  subscribe(fn) {
    if (typeof fn !== 'function') throw new TypeError('note-subscriber-invalid');
    this._listeners.add(fn);
    return () => { this._listeners.delete(fn); };
  }

  // Observational only: a resolved remote notification need not represent
  // an edit. Keep its actual visible map changes separate from local save
  // tickets/dirty state, so delayed project replacement can fence them.
  get remoteVisibleRevision() { return this._remoteVisibleRevision; }

  _setRemoteVisibleEntry(map,k,value) {
    if(!map.has(k)||map.get(k)!==value)this._remoteVisibleRevision++;
    map.set(k,value);
  }

  _deleteRemoteVisibleEntry(map,k) {
    if(map.delete(k))this._remoteVisibleRevision++;
  }

  _notifyChange(kind, detail = null) {
    const event = { kind, detail, count: this.count, remote: kind === 'remote-sync' };
    if (typeof this.onChange === 'function') {
      try { this.onChange(event); }
      catch { recordFallback('names:catch_L426'); /* observer isolation */ }
    }
    for (const fn of this._listeners) {
      try { fn(event); }
      catch { recordFallback('names:catch_L430'); /* observer isolation */ }
    }
  }

  _markLocalDirty(kind, recordKey, value, { deferFence = false, pendingSeed = this._waitingForInitialMirror } = {}) {
    const rev = ++this._revCounter;
    const updatedAt = Date.now();
    const commentBasis = this._useIdb && kind === 'comments' ? {
      entryRevision:this._commentRevisions.get(String(recordKey)) || 0,
      fenceRevision:this._commentFenceRevision, clearTicket:this._commentClearTicket,
      witness:!deferFence && !(this._commentRevisions.get(String(recordKey))||this._commentClearTicket) && this._authoritativeNotes
        ? this._idb?.captureCommentFence?.(this.id) : null,
    } : null;
    const dirty = {
      // #10290 (notes-idb.test.mjs): transactions and save:false setters
      // bypass _persistDelta. Include their rows in the same initial seed.
      ...(pendingSeed ? { pendingSeed:true } : {}),
      ...(commentBasis ? { commentBasis } : {}),
      kind,
      key: String(recordKey),
      value: value == null ? null : String(value),
      deleted: value == null,
      rev,
      updatedAt,
    };
    this._localDirty.set(`${kind}:${recordKey}`,dirty);
    return { rev, updatedAt, ...(commentBasis?{commentBasis}:{}) };
  }

  get hasAuthoritativeNoteSnapshot() {
    if (!this._useIdb) return this._deltaScanComplete &&
      (this._snapshotState === SNAPSHOT_VALID || this._snapshotState === SNAPSHOT_TOMBSTONE);
    return this._authoritativeNotes && !this._fullNoteReadFailed && !this._mirrorRefreshRequired;
  }
  get hasPendingProjectMirror() { return this._pendingProjectMirror != null; }
  get hasPendingPointWrites() {
    for (const edit of this._localDirty.values()) if (edit.pendingSeed) return true;
    return false;
  }
  get hasPendingMirrorEdits() { return this.hasPendingPointWrites || (this._deferredSnapshot > 0 && !this._authoritativeNotes); }
  get _waitingForInitialMirror() {
    return this._useIdb && !this._authoritativeNotes && !this._commentClearTicket
      && (this._restoringMirror || this.needsMirrorSeedRecovery || this._awaitingDelta?.());
  }
  // NOTES-IDB-INCOMPLETE-MIGRATION (tests/names-multitab-sync.test.mjs):
  // a transient read failure on delta.comments.4096 must leave it available
  // for reload. A partial seed deletes it in _clearDeltas, and a mirror or
  // first point write would hide it by creating a new primary.
  get _legacyReadError() {
    if (!this._useIdb || this._authoritativeNotes || this._snapshotState === SNAPSHOT_TOMBSTONE) return null;
    if (this._snapshotState === SNAPSHOT_INVALID) return 'INVALID_SNAPSHOT';
    if (this._snapshotState === SNAPSHOT_UNAVAILABLE) return 'SNAPSHOT_READ_ERROR';
    return this._deltaScanComplete ? null : 'DELTA_SCAN_INCOMPLETE';
  }
  get needsMirrorSeedRecovery() { return !!this._legacyReadError || this.hasPendingProjectMirror || this.hasPendingMirrorEdits || this._fullNoteReadFailed || this._mirrorSeedFailed || this._mirrorRefreshRequired; }
  get requiresAtomicMirrorSeed() { return this._useIdb; }

  // REG-ORDINARY-LEGACY-RECOVERY: a completed primary migration can
  // coexist with later confirmed legacy edits. Keep that warning separate
  // from primary write receipts; neither source is overwritten or removed.
  get legacyMigrationRecoveryError() { return this._legacyMigrationRecoveryError; }
  _legacyRecoveryMarkerKey() { return LEGACY_RECOVERY_PREFIX + this.id; }
  _legacyMemoRetainedKey() { return LEGACY_MEMO_RETAINED_PREFIX + this.id; }

  _rememberRetainedLegacyMemos(snapshot) {
    const storage = this._storage();
    if (!storage || !snapshot || new TextEncoder().encode(snapshot.witness).byteLength > this._maxBytes ||
        !this._sameLegacyMemoRecoverySource(snapshot.observed)) return false;
    try {
      storage.setItem(this._legacyMemoRetainedKey(), snapshot.witness);
      return storage.getItem(this._legacyMemoRetainedKey()) === snapshot.witness
        && this._sameLegacyMemoRecoverySource(snapshot.observed);
    } catch (error) { recordFallback('names:legacy-memo-retained',error); return false; }
  }
  _markLegacyMigrationRecovery() {
    let persisted = false;
    try {
      const storage = this._storage();
      if (storage) {
        storage.setItem(this._legacyRecoveryMarkerKey(),'pending');
        persisted = storage.getItem(this._legacyRecoveryMarkerKey()) === 'pending';
      }
    } catch (error) { recordFallback('names:legacy-recovery-marker',error); }
    const error = {
      code: persisted ? 'LEGACY_MIGRATION_RECOVERY' : 'LEGACY_MIGRATION_RECOVERY_VOLATILE',
      message:'The confirmed primary and preserved legacy copy require separate recovery.',
      recoveryRequired:true,
    };
    this._legacyMigrationRecoveryError = error;
    return error;
  }

  _restoreLegacyMigrationWarning() {
    const previous = this._legacyMigrationRecoveryError;
    if ((previous && previous.code !== 'LEGACY_MIGRATION_RECOVERY_READ') || !this.id || !this._useIdb) return;
    try {
      // REG-ORDINARY-LEGACY-RECOVERY: a denied global property access is
      // an unverified reminder, not the same thing as intentionally absent
      // storage. Keep the exception here so ordinary primary receipt remains
      // independent and the same recovery retry can report the denied read.
      const storage = this._hasCustomStorage || this.memoryOnly
        ? this._storage() : globalThis.localStorage;
      if (!storage) return;
      if (storage.getItem(this._legacyRecoveryMarkerKey()) !== 'pending') {
        const retained = storage.getItem(this._legacyMemoRetainedKey());
        if (retained !== null) {
          const current = this._readLegacyMemoRecoverySnapshot();
          if (!current) throw new Error('legacy memo source unreadable or changed during read');
          if (current.witness !== retained) {
            const error = this._markLegacyMigrationRecovery();
            this.onSaveError?.(error);
            return;
          }
        } else if (this._legacyMigrationSourceWasSeeded && storage.getItem(PREFIX + this.id) !== null) {
          // The IDB seed flag is durable with the primary. A prior version,
          // crash after seed, or quota failure can leave no retained witness.
          // Do not assume that an untracked ordinary memo copy agreed with
          // the primary: retain it and ask for explicit comparison.
          const current = this._readLegacyMemoRecoverySnapshot();
          if (!current) throw new Error('legacy memo source unreadable or changed during read');
          const ordinaryEvidence=Object.keys(current.comments).length ||
            [...current.observed.keys()].some(k=>k.startsWith(this._deltaPrefix+'comments.')) ||
            (this.comments.size&&JSON.parse(current.observed.get(PREFIX+this.id))?.cleared===true);
          if (ordinaryEvidence) {
            const error = this._markLegacyMigrationRecovery();
            this.onSaveError?.(error);
            return;
          }
        }
        if (previous) {
          this._legacyMigrationRecoveryError = null;
          this.onSaveSuccess?.();
        }
        return;
      }
      this._legacyMigrationRecoveryError = {
        code:'LEGACY_MIGRATION_RECOVERY',
        message:'Preserved legacy copy requires separate recovery.',
        recoveryRequired:true,
      };
      this.onSaveError?.(this._legacyMigrationRecoveryError);
    } catch (error) {
      recordFallback('names:legacy-recovery-read',error);
      this._legacyMigrationRecoveryError = {
        code:'LEGACY_MIGRATION_RECOVERY_READ',
        message:'The legacy recovery reminder could not be read.',
        recoveryRequired:true,
      };
      this.onSaveError?.(this._legacyMigrationRecoveryError);
    }
  }

  _sameLegacyMemoRecoverySource(observed, sourceId = this.id) {
    const storage = this._storage();
    const base = PREFIX + sourceId;
    const prefix = base + '.delta.comments.';
    try {
      if (!storage || storage.getItem(base) !== observed.get(base)) return false;
      const seen = new Set();
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(prefix)) continue;
        if (seen.has(key) || !observed.has(key) || storage.getItem(key) !== observed.get(key)) return false;
        seen.add(key);
      }
      return seen.size === observed.size - 1 && storage.getItem(base) === observed.get(base);
    } catch (error) { recordFallback('names:legacy-recovery-source-read',error); return false; }
  }

  _sameAdoptedMemoRecoverySource(adopted) {
    if(!adopted)return false;
    const storage=this._storage();
    try {
      if(!storage||storage.getItem(PREFIX+this.id)!==adopted.baseRaw)return false;
      for(const [key,raw] of adopted.rows)if(storage.getItem(key)!==raw)return false;
      return storage.getItem(PREFIX+this.id)===adopted.baseRaw;
    }catch(error){recordFallback('names:ordinary-adopted-recovery-read',error);return false;}
  }

  _readLegacyMemoRecoverySnapshot({allowMissing=false,adoptedRecovery=null,sourceId=this.id}={}) {
    const storage = this._storage();
    if (!storage) return null;
    // Witness the exact bytes used by the ordinary memo reader, not a
    // different snapshot taken before it; require an unchanged readback.
    const observed = new Map();
    const base = PREFIX + sourceId;
    const prefix = base + '.delta.comments.';
    const reader = new NoteStore(sourceId,[],{storage:{
      getItem(key) {
        const raw = storage.getItem(key);
        if (key === base || key.startsWith(prefix)) observed.set(key,raw);
        return raw;
      },
      get length() { return storage.length; },
      key(i) { return storage.key(i); },
    },enableSync:false,skipOrdinaryMemoJournal:true});
    try {
      if (!(allowMissing && reader._snapshotState === SNAPSHOT_MISSING && reader._deltaScanComplete) && reader._snapshotState !== SNAPSHOT_TOMBSTONE &&
          (reader._snapshotState !== SNAPSHOT_VALID || !reader._deltaScanComplete)) {
        // #7160: only an explicit successful adoption can authorize an
        // otherwise unbound orphan overlay as ordinary source evidence.
        // Revalidate the same complete raw rows and base, never guess a
        // missing generation or ignore an additional unknown delta.
        if(!allowMissing||!adoptedRecovery||
            !(reader._snapshotState===SNAPSHOT_MISSING ||
              (reader._snapshotState===SNAPSHOT_VALID&&reader._snapshotGeneration==null))||
            observed.get(base)!==adoptedRecovery.baseRaw||!reader._unreadableDeltaKeys.size||
            [...reader._unreadableDeltaKeys].some(k=>!adoptedRecovery.rows.has(k))||
            !this._sameAdoptedMemoRecoverySource(adoptedRecovery))return null;
        for(const [key,raw] of [...adoptedRecovery.rows].sort(([a],[b])=>a<b?-1:a>b?1:0)){
          if(!key.startsWith(prefix))continue;
          if(observed.get(key)!==raw)return null;
          const row=JSON.parse(raw);
          if(row?.kind!=='comments'||typeof row.key!=='string')return null;
          if(row.deleted)reader.comments.delete(row.key);
          else reader.comments.set(row.key,String(row.value??''));
        }
      }
      if (!this._sameLegacyMemoRecoverySource(observed, sourceId)) return null;
      // A separate complete ordinary memo snapshot for manual comparison.
      // A missing key represents absence, not an instruction to merge/delete.
      const entries = [...reader.comments].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
      return {observed, witness:JSON.stringify(entries), comments:Object.fromEntries(entries)};
    } finally { reader.dispose(); }
  }

  legacyMemoRecoveryBackup({withWitness=false} = {}) {
    this._legacyMemoRecoveryWitness = null;
    this._legacyMemoRecoveryWitnessToken = null;
    if (this._legacyMigrationRecoveryError?.code === 'LEGACY_MIGRATION_RECOVERY_READ') this._restoreLegacyMigrationWarning();
    if (!this._legacyMigrationRecoveryError || this._legacyMigrationRecoveryError.code === 'LEGACY_MIGRATION_RECOVERY_READ') return null;
    const snapshot = this._readLegacyMemoRecoverySnapshot();
    if (!snapshot) return null;
    this._legacyMemoRecoveryWitness = snapshot;
    // REG-ORDINARY-LEGACY-COPY-RECEIPT: another sheet may read a new
    // snapshot while clipboard copying is pending. Only its opaque token
    // identifies the exact source witness; never expose raw mixed fields.
    const token = this._legacyMemoRecoveryWitnessToken = Object.freeze({});
    const text = JSON.stringify({format:'hex-legacy-memo-recovery-v1',id:this.id,comments:snapshot.comments});
    return withWitness ? {text,token} : text;
  }

  acknowledgeLegacyMigrationRecovery(expectedToken = undefined) {
    const error = this._legacyMigrationRecoveryError;
    if (!error) return expectedToken === undefined;
    if (expectedToken !== undefined && expectedToken !== this._legacyMemoRecoveryWitnessToken) return false;
    if (error.code === 'LEGACY_MIGRATION_RECOVERY_READ' || !this._legacyMemoRecoveryWitness ||
        !this._sameLegacyMemoRecoverySource(this._legacyMemoRecoveryWitness.observed)) return false;
    // Acknowledgement retires the visible reminder, not the legacy copy.
    // Remember the exact reviewed memo value so a later old-tab edit can
    // raise a new reminder rather than silently disappearing on reopen.
    if (!this._rememberRetainedLegacyMemos(this._legacyMemoRecoveryWitness)) return false;
    try {
      const storage = this._storage();
      if (storage) {
        storage.removeItem(this._legacyRecoveryMarkerKey());
        if (storage.getItem(this._legacyRecoveryMarkerKey()) !== null) return false;
      }
    } catch (err) { recordFallback('names:legacy-recovery-acknowledge',err); return false; }
    // Acknowledge only the reminder. Never modify the legacy source.
    this._legacyMemoRecoveryWitness = null;
    this._legacyMemoRecoveryWitnessToken = null;
    this._legacyMigrationRecoveryError = null;
    if (this.lastSaveError === error) this.lastSaveError = null;
    if (this._mirrorSaveError === error) this._mirrorSaveError = null;
    this.onSaveSuccess?.();
    return true;
  }
  // REG-ORDINARY-MEMO-JOURNAL: the fallback's legacy mutable key cannot
  // atomically protect another tab's confirmed memo. Keep a separate bounded
  // recovery receipt; mismatch is explicit, not an automatic winner/replay.
  get ordinaryMemoRecoveryError() { return this._ordinaryMemoRecoveryError; }
  _refreshOrdinaryMemoJournal(notify = true, update = true) {
    let scan;
    try {
      // A denied getter differs from intentionally absent/custom storage.
      // The browser may have a prior recovery receipt we cannot inspect.
      const storage=this._hasCustomStorage||this.memoryOnly?this._storage():globalThis.localStorage;
      scan=readOrdinaryMemoJournal(storage,this.id);
    } catch(error) {
      if(this._useIdb&&!this._authoritativeNotes)this._ordinaryMemoNeedsLegacyReload=true;
      scan={...readOrdinaryMemoJournal(null,this.id),error:{code:'ORDINARY_MEMO_JOURNAL_READ',
        message:error?.message||'Could not access ordinary memo recovery storage.',recoveryRequired:true}};
    }
    if(!update)return scan;
    this._ordinaryMemoRecoveryError = scan.error || this._ordinaryMemoJournalWriteError;
    const code=this._ordinaryMemoRecoveryError?.code??null;
    if (notify && this._ordinaryMemoRecoveryPublishedCode!==code) {
      this._ordinaryMemoRecoveryPublishedCode=code;
      if (this._ordinaryMemoRecoveryError) this.onSaveError?.(this._ordinaryMemoRecoveryError);
      else if(!this.dirty&&!this._localDirty.size&&!this.lastSaveError)this.onSaveSuccess?.();
    }
    return scan;
  }

  ordinaryMemoRecoveryRecords({notify=false,readOnly=false}={}) {
    // REG-ORDINARY-MEMO-RECOVERY-REFRESH: rendering/copy verification may
    // scan without changing the published recovery status. An explicit
    // user refresh separately synchronizes the existing App recovery badge,
    // not a primary save receipt or autosave event.
    const scan=this._refreshOrdinaryMemoJournal(false,!readOnly||notify);
    if(notify){
      const code=this._ordinaryMemoRecoveryError?.code??null;
      if(this._ordinaryMemoRecoveryPublishedCode!==code){
        this._ordinaryMemoRecoveryPublishedCode=code;
        this._notifyChange('ordinary-memo-recovery');
      }
    }
    return {...scan,error:scan.error||this._ordinaryMemoJournalWriteError};
  }

  acknowledgeOrdinaryMemoRecovery(id,witness) {
    if (!ackOrdinaryMemoReceipt(this._storage(),this.id,id,witness)) return false;
    this._ordinaryMemoJournalWriteError = null;
    const old=this.lastSaveError;
    const scan=this._refreshOrdinaryMemoJournal();
    if (old?.code?.startsWith('ORDINARY_MEMO_JOURNAL_') && !scan.error && !this._localDirty.size && !this.dirty) {
      this.lastSaveError=null;
      this.lastMutationSaved=true;
      this.onSaveSuccess?.();
    }
    this._notifyChange('ordinary-memo-recovery');
    return true;
  }

  _ordinaryMemoJournalFailure(error) {
    this._ordinaryMemoJournalWriteError=error;
    this._ordinaryMemoRecoveryError=error;
    this._ordinaryMemoRecoveryPublishedCode=error.code??null;
    return this._saveFailure(error.code,error,{recoveryRequired:true});
  }

  _ordinaryMemoJournalRelevantConflict(scan,kind,key) {
    return scan.records.some(r=>r.conflict&&!r.superseded && r.phase==='confirmed' &&
      (kind!=='point'||r.kind!=='point'||r.key===key));
  }

  _beginOrdinaryMemoJournal(storage,kind,generation,after,before,key=null,scan=null,detail={}) {
    scan ||= this._refreshOrdinaryMemoJournal(false);
    if (scan.error?.code==='ORDINARY_MEMO_JOURNAL_READ' || (kind==='point'&&scan.error?.code==='ORDINARY_MEMO_JOURNAL_CAPACITY') ||
        this._ordinaryMemoJournalRelevantConflict(scan,kind,key)) {
      return {error:scan.error||{code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'Unresolved ordinary memo recovery receipt.'}};
    }
    const supersedes=scan.records.filter(r=>!r.superseded &&
      (kind!=='point'||(r.kind==='point'&&r.key===key&&r.generation===generation&&
        (r.after===before||r.phase==='pending'))) &&
      (!r.conflict||(r.phase==='pending'&&r.writer===this._tabId))).map(r=>r.id);
    return beginOrdinaryMemoReceipt(storage,this.id,scan,{
      id:nextNoteGeneration(),writer:this._tabId,kind,generation,before,after,supersedes,...detail,
      ...(kind==='point'?{key}:{}),
    });
  }

  _confirmOrdinaryMemoJournal(storage,ticket) {
    if (!confirmOrdinaryMemoReceipt(storage,ticket)) return this._ordinaryMemoJournalFailure({
      code:'ORDINARY_MEMO_JOURNAL_CAPACITY',message:'Could not confirm the preserved ordinary memo receipt.',
    });
    this._ordinaryMemoJournalWriteError=null;
    const scan=this._refreshOrdinaryMemoJournal();
    if (this._ordinaryMemoJournalRelevantConflict(scan,ticket.record.kind,ticket.record.key) ||
        scan.error?.code==='ORDINARY_MEMO_JOURNAL_READ')
      return this._ordinaryMemoJournalFailure(scan.error||{code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'Ordinary memo commit could not be verified.'});
    retireSupersededOrdinaryMemoReceipts(storage,this.id,scan);
    // REG-ORDINARY-MEMO-JOURNAL-FINAL-SCAN: retirement can overlap a
    // peer completion or another denied read. The last verification, not
    // just the pre-retirement scan, must permit this exact primary receipt.
    const finalScan=this._refreshOrdinaryMemoJournal();
    if(this._ordinaryMemoJournalRelevantConflict(finalScan,ticket.record.kind,ticket.record.key)||
        finalScan.error?.code==='ORDINARY_MEMO_JOURNAL_READ')
      return this._ordinaryMemoJournalFailure(finalScan.error||{code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'Ordinary memo commit could not be verified after receipt retirement.'});
    return true;
  }

  // #10298 REG-SESSION-ONLY-OWNER (ordinary-session-persistence-regressions):
  // A caller that explicitly disables the primary adapter, or deliberately
  // supplies an unkeyed store, has no primary namespace to overwrite. The
  // session owner may capture/merge its live draft without claiming a primary
  // receipt. An inaccessible implicit adapter is NOT an intentional omission.
  get hasSessionOnlyNotesMirror() {
    return !this._idb && !this.memoryOnly && !this._enableSync && !this.legacyIds.length &&
      (!this.id || (this._hasCustomStorage && this._customStorage === null));
  }

  get canCaptureNotesMirror() {
    // REG-ORDINARY-FALLBACK-PRIMARY: an unreadable local primary is not
    // a complete automatic backup, nor a license to replace it with an older mirror.
    if (!this._useIdb) return this.memoryOnly || ((this.hasSessionOnlyNotesMirror || this._storage() != null) &&
      this._deltaScanComplete &&
      !['ORDINARY_MEMO_JOURNAL_CONFLICT','ORDINARY_MEMO_JOURNAL_PENDING','ORDINARY_MEMO_JOURNAL_READ'].includes(this._ordinaryMemoRecoveryError?.code) &&
      !this.legacyCandidate && this._snapshotState !== SNAPSHOT_INVALID && this._snapshotState !== SNAPSHOT_UNAVAILABLE);
    return (!this._restoringMirror && !this.needsMirrorSeedRecovery
      && !this._commentClearTicket && !this._noteReplacePending && (this._authoritativeNotes || this._confirmedMissingPrimary));
  }

  // A complete, genuinely absent fallback primary may have an ordinary
  // unsaved draft worth backing up. This is never a primary receipt or a
  // license to restore an older mirror into the live, dirty store.
  get canCapturePendingNotesMirror() {
    if(this._useIdb||this.memoryOnly||this._snapshotState!==SNAPSHOT_MISSING||
        !this.canCaptureNotesMirror||!this._localDirty.size||!this.dirty||
        [...this._localDirty.values()].some(edit=>edit.kind!=='comments'))return false;
    const storage=this._storage();
    if(!storage)return false;
    const source=this._readLegacyMemoRecoverySnapshot({allowMissing:true});
    return !!source&&source.observed.get(PREFIX+this.id)===null&&
      !readOrdinaryMemoJournal(storage,this.id).error;
  }

  // A read failure (or an in-flight first load) is not a confirmed empty
  // primary. Only a successful "not found" may seed IDB from an old mirror.
  get canRestoreNotesFromMirror() {
    if (!this._useIdb) return this.memoryOnly || ((this.hasSessionOnlyNotesMirror || this._storage() != null) &&
      this._snapshotState === SNAPSHOT_MISSING &&
      this._deltaScanComplete && !this._ordinaryMemoRecoveryError && !this.legacyCandidate && !this.dirty && !this._localDirty.size);
    return (!this._legacyReadError && this._confirmedMissingPrimary && !this._authoritativeNotes && !this._restoringMirror
      && this._idbPendingWrites === 0 && [...this._localDirty.values()].every(edit => edit.pendingSeed));
  }

  // REG-NOTES-MIRROR-SEED. Auto-restore callers await the actual primary
  // receipt; they never paint an old mirror in the live maps before commit.
  /** @param {object} snapshot @param {{guard?:()=>boolean, project?:boolean, migration?:boolean}} [options] */
  async restoreNotesFromMirror(snapshot, { guard = () => true, project = false, migration = false } = {}) {
    if (!this.requiresAtomicMirrorSeed || this._disposed || !guard()) return { seeded:false, refreshed:false };
    // #10290 (tests/workspace-resilience.test.mjs): if the only memo is in
    // a project whose seed failed, an empty delta cannot stand in for it.
    // Keep the staged rows until a complete primary read or explicit clear.
    if (project) this._pendingProjectMirror = snapshot;
    if (!this.canRestoreNotesFromMirror) return { seeded:false, refreshed:false };
    const ordinaryJournal=this._refreshOrdinaryMemoJournal();
    const ordinaryError=ordinaryJournal.error&&(ordinaryJournal.records.length||ordinaryJournal.error.code==='ORDINARY_MEMO_JOURNAL_READ')
      ? ordinaryJournal.error : this._ordinaryMemoNeedsLegacyReload?{code:'ORDINARY_MEMO_JOURNAL_READ',
        message:'Recheck the previously inaccessible ordinary memo source before restoring.',recoveryRequired:true}:null;
    if(ordinaryError){
      this._confirmedMissingPrimary=false;
      this._mirrorSaveError=this.lastSaveError=ordinaryError;
      this.onSaveError?.(ordinaryError);
      return {seeded:false,refreshed:false,error:ordinaryError};
    }
    if (!migration && this.hasPendingProjectMirror) snapshot = this._pendingProjectMirror;
    const revision = this._revCounter;
    const epoch = this._commentClearEpoch;
    const ordinarySourceStillReadable=()=>{
      const latest=this._refreshOrdinaryMemoJournal(false);
      return !this._ordinaryMemoNeedsLegacyReload &&
        !(latest.error&&(latest.records.length||latest.error.code==='ORDINARY_MEMO_JOURNAL_READ'));
    };
    const current = () => !this._disposed && revision === this._revCounter && guard()
      && ordinarySourceStillReadable()
      && (!migration || this._sameMigrationSource(this._migrationSource));
    this._restoringMirror = true;
    this._confirmedMissingPrimary = false;
    this._hydrateSeq++; // invalidate any read initiated before this seed
    let result;
    try {
      if (typeof this._idb.seedIfMissing !== 'function') throw new Error('Atomic notes restoration unavailable');
      // #10290 (notes-idb.test.mjs): the failed delta may contain the only
      // copy of comment 7. Add edits held for this seed without replacing it.
      const pending = new Map(this._localDirty);
      const beforeSeed = this._idbQueue;
      const deferred = this._deferredSnapshot;
      const localStructs = deferred ? copyStructs(this.structs) : undefined;
      result = await this._idb.seedIfMissing(this.id, snapshot, {
        guard:current, pending, localStructs, baseStructs:this._idbSnapshot.structs,
      });
      if (this._disposed || !guard()) return { ...result, detached:true, refreshed:false };
      if (result.seeded && Number.isSafeInteger(result.revision) && result.revision > 0 &&
          epoch === this._commentClearEpoch) {
        // REG-NOTES-OWN-SEED-SUCCESSOR: record only local names/memos
        // inserted by this seed, not a peer's winning primary or backup-only rows.
        this._ownSeedReceipt = { revision: result.revision, epoch, guard,
          rows: new Map([...pending].filter(([, edit]) => edit.kind === 'names' || edit.kind === 'comments')) };
      }
      if ((result.seeded || (result.empty && current())) && (pending.size || localStructs)) {
        // Only a matching local basis may be refreshed by the complete read.
        if (localStructs) this._idbSnapshot.structs = localStructs;
        if (this._deferredSnapshot === deferred) this._deferredSnapshot = 0;
        for (const [key, edit] of pending) {
          if (this._localDirty.get(key) !== edit) continue;
          this._localDirty.delete(key);
          if (edit.kind === 'comments') this._commentCanonical.delete(edit.key);
        }
        this.dirty = !!this._deferredSnapshot || this._localDirty.size > 0 || !!this._idbSnapshot.error;
        this.lastMutationSaved = !this.dirty;
        // Supersede the deferred point's false receipt, never a later write.
        if (this._idbQueue === beforeSeed && !this.dirty) this._idbQueue = Promise.resolve(true);
      }
      this._updateIdbRevision(result?.revision); // includes known competing receipt
      this._authoritativeNotes ||= result.primaryPresent === true;
      this._mirrorRefreshRequired = result.primaryPresent === true;
      this._mirrorSeedFailed = false;
    } catch (error) {
      if (!this._disposed && guard()) {
        this._mirrorSeedFailed = true;
        this._mirrorSaveError = this.lastSaveError = normalizeSaveError(error);
        this.onSaveError?.(this.lastSaveError);
      }
      return { seeded:false, refreshed:false, error:normalizeSaveError(error) };
    } finally {
      this._restoringMirror = false;
    }
    // Read primary again even when another tab won the seed race. Never
    // treat a stale miss as proof of emptiness after a known receipt.
    // The migration owner will compare and remember its exact retained
    // ordinary memo source immediately after this seed refresh. A different
    // (including losing) client must still diagnose an untracked source.
    const loaded = await this.hydrateFromIdb({ migrate:false, deferLegacyRecoveryCheck:migration && result.seeded });
    if (this._disposed || !guard()) return { ...result, detached:true, refreshed:false };
    // A valid empty mirror needs no insert, but cancellation and incomplete
    // reads can also return "not found"; require the current confirmed miss.
    const refreshed = (loaded.found === true && !this._mirrorRefreshRequired)
      || (result.empty === true && current() && !loaded.error && this.canRestoreNotesFromMirror);
    return { ...result, refreshed, ...(loaded.error ? { error:loaded.error } : {}) };
  }

  // A later mirror receipt does not acknowledge a failed or queued primary
  // edit. Await exactly the captured writer queue and reject newer edits.
  async confirmPrimarySave({commentAddr = null} = {}) {
    if (!this._useIdb) {
      // REG-SESSION-ONLY-OWNER (#10298): a successful session backup is
      // never a receipt for a deliberately absent primary adapter.
      if (this.hasSessionOnlyNotesMirror) return false;
      // REG-ORDINARY-RECEIPT (ordinary-notes-persistence-regressions.test.mjs):
      // B's successful point write does not confirm A's retained failed draft.
      if (this._disposed || this.lastMutationSaved === false || this._cleanupPending) return false;
      // A restored secondary memo is not a receipt from an absent primary.
      if (!this.memoryOnly && this._snapshotState === SNAPSHOT_MISSING &&
          (commentAddr==null ? this.comments.size>0 : this.comments.has(key(commentAddr)))) return false;
      if (!this.memoryOnly && !this._skipOrdinaryMemoJournal) {
        const scan=this._refreshOrdinaryMemoJournal();
        if (scan.error?.code==='ORDINARY_MEMO_JOURNAL_READ' ||
            (commentAddr==null ? this._ordinaryMemoJournalRelevantConflict(scan,'snapshot',null)
              || scan.records.some(r=>!r.superseded&&r.phase==='pending'&&r.writer===this._tabId)
            : this._ordinaryMemoJournalRelevantConflict(scan,'point',key(commentAddr)))) return false;
      }
      if (commentAddr != null) return !this._localDirty.has('comments:' + key(commentAddr))
        && (!this.lastSaveError || this._localDirty.size > 0);
      return !this.lastSaveError && !this.dirty && !this._localDirty.size;
    }
    const edit = commentAddr == null ? null : this._localDirty.get('comments:' + key(commentAddr));
    const receipt = this._commentReceipts.get(edit) ?? this._idbQueue;
    const rev = this._revCounter, epoch = this._commentClearEpoch;
    const result = await receipt;
    if (this._disposed || result === false || epoch !== this._commentClearEpoch) return false;
    // REG-COMMENT-SCOPED-RECEIPT (#10285, tests/notes-idb.test.mjs and
    // fe-sweep-r3-track-04.test.mjs): only a successor on this row can
    // invalidate its receipt. Another write can still block store-wide success.
    if (edit) return Number.isSafeInteger(edit.committedRevision)
      && this._commentRevisions.get(edit.key) === edit.committedRevision
      && !this._localDirty.has('comments:' + edit.key) && this.confirmedComment(commentAddr) === edit.value;
    return receipt === this._idbQueue && rev === this._revCounter && this._idbPendingWrites === 0
      && this._localDirty.size === 0 && this.lastMutationSaved && !this.lastSaveError;
  }

  // Current live drafts are deliberately separate from primary durability.
  // Ordinary comment projection is supplied by the comment-specific witness.
  persistenceEntries(kind) {
    const live=this._mapForDelta(kind);
    if(kind!=='comments'||!this._commentCanonical.size)return live;
    const persisted=new Map(live);
    for(const [k,value] of this._commentCanonical) {
      if(value===null)persisted.delete(k);else persisted.set(k,value);
    }
    return persisted;
  }

  _snapshotObject(generation = null) {
    return {
      v: 2,
      generation: generation || this._snapshotGeneration || nextNoteGeneration(),
      names: Object.fromEntries(this.names),
      comments: Object.fromEntries(this.comments),
      vars: Object.fromEntries(this.vars),
      types: Object.fromEntries(this.types),
      structs: this.structs,
    };
  }

  _broadcastSync(payload) {
    if (!this._channel || this._disposed || !this.id) return;
    try {
      this._channel.postMessage({
        tabId: this._tabId,
        storeId: this.id,
        ...payload,
      });
    } catch { recordFallback('names:catch_L468'); /* ignore cross-tab broadcast failure */ }
  }

  _writePing(rev, idbRev = null) {
    const storage = this._storage();
    if (!storage || !this._pingKey || this._disposed) return;
    try {
      storage.setItem(this._pingKey, JSON.stringify({
        tabId: this._tabId,
        rev,
        ...(Number.isFinite(idbRev) ? { idbRev } : {}),
        ts: Date.now(),
      }));
    } catch { recordFallback('names:catch_L481'); /* ping is best effort */ }
  }

  _updateIdbRevision(revision) {
    if (Number.isFinite(revision) && revision > this._idbRevision) {
      this._idbRevision = revision;
    }
  }

  _queueIdbWrite(workFn, onDone = null, snapshotBasis = null) {
    this._idbPendingWrites++;
    const task = this._idbQueue.then(async () => {
      try {
        const result = await workFn();
        if (this._disposed) return true;
        if (Number.isSafeInteger(result?.revision) && result.revision > 0) this._authoritativeNotes = true;
        this._updateIdbRevision(result?.revision);
        if (result?.pendingSeed) {
          this.dirty = true;
          this.lastMutationSaved = false;
          return false;
        }
        if (result?.commentConflict) {
          if(this._idbSnapshot.error) {
            this.dirty=true;this.lastMutationSaved=false;this.lastSaveError=this._idbSnapshot.error;
            return false;
          }
          return this._saveFailure('NOTES_COMMENT_CONFLICT', new Error('Another editor changed these notes. Re-edit the local draft after refresh.'));
        }
        if (snapshotBasis) snapshotBasis.error = null;
        onDone?.(result);
        if (this._idbPendingWrites <= 1) {
          // REG-NOTES-CONFLICT-RECEIPT (#10282, tests/notes-idb.test.mjs):
          // acknowledge a committed delta without claiming the whole snapshot
          // is durable. Only its own retry or a replacement retires this error.
          if (this._idbSnapshot.error) {
            this.dirty = true;
            this.lastMutationSaved = false;
            this.lastSaveError = this._idbSnapshot.error;
            return true;
          }
          this.dirty = !!this._deferredSnapshot || this._localDirty.size > 0;
          this.lastMutationSaved = !this.dirty;
          // REG-POINT-RECOVERY (#10285, tests/names-multitab-sync.test.mjs):
          // a successful later write clears a transient point failure. Dirty
          // rows still block whole-store confirmation, and an uncommitted
          // comment must keep its failure visible for a deliberate retry.
          if (!this.dirty || !this._commentCanonical.size) {
            this.lastSaveError = null;
            this.onSaveSuccess?.();
          }
        }
        return true;
      } catch (error) {
        if (this._disposed) return false;
        this.dirty = true;
        this.lastMutationSaved = false;
        this.lastSaveError = normalizeSaveError(error);
        if (snapshotBasis) snapshotBasis.error = this.lastSaveError;
        else if (this.hasPendingPointWrites) this._mirrorSaveError = this.lastSaveError;
        this.onSaveError?.(this.lastSaveError);
        return false;
      } finally {
        this._idbPendingWrites = Math.max(0, this._idbPendingWrites - 1);
      }
    });
    this._idbQueue = task;
    return task;
  }

  async flush() {
    await this._idbQueue;
    if (this._idb && typeof this._idb.flush === 'function') {
      await this._idb.flush();
    }
  }

  async saveAsync({ replace = false, pendingImport = null } = {}) {
    if (!this._useIdb) return this.save({ replace });
    // #10290 (notes-idb.test.mjs): a failed legacy migration has its own
    // complete source. Retry its insert-only write, never replace a peer.
    if (!replace && this._legacyRows && this._waitingForInitialMirror && this._mirrorSeedFailed && !this.hasPendingPointWrites) {
      const result = await this.hydrateFromIdb();
      return result.migrated && !this.dirty && !this.lastSaveError;
    }
    const ok = this.save({ replace, pendingImport });
    if (!ok) return false;
    if (pendingImport) {
      await this._idbQueue;
      return pendingImport.committed === true;
    }
    const receipt = this._idbQueue;
    const committed = await receipt;
    return committed === true && this._localDirty.size === 0 && !this.lastSaveError;
  }

  async hydrateFromIdb({ migrate = true, recoverClear = null, guard = () => true, deferLegacyRecoveryCheck = false } = {}) {
    if (!this._useIdb || !this._idb || this._disposed || this._restoringMirror) return { found: false, migrated: false };
    const recovering=()=>recoverClear!=null&&recoverClear===this._commentClearTicket&&recoverClear.recovering===true;
    if (recoverClear&&!recovering() || this._commentClearTicket?.recovering&&!recovering())
      return { found:false, migrated:false };
    const seq = ++this._hydrateSeq;
    const recoveringRead = this._fullNoteReadFailed || (this._mirrorSeedFailed && !this._confirmedMissingPrimary);
    this._confirmedMissingPrimary = false;
    let loaded;
    try {
      loaded = await this._idb.loadStore(this.id);
    } catch (error) {
      if (this._disposed || seq !== this._hydrateSeq || !guard()) return { found: false, migrated: false };
      // A later point-save receipt cannot tell us which other rows we failed to read.
      this._fullNoteReadFailed = true;
      this.lastSaveError = normalizeSaveError(error);
      this._mirrorSaveError = this.lastSaveError;
      this.onSaveError?.(this.lastSaveError);
      return { found: false, migrated: false, error: this.lastSaveError };
    }
    if (this._disposed || seq !== this._hydrateSeq || !guard() || (this._idbPendingWrites > 0&&!recovering()) ||
        this._restoringMirror || (recoverClear&&!recovering())) {
      return { found: false, migrated: false };
    }
    const loadedRev = Number.isFinite(loaded?.meta?.revision) ? loaded.meta.revision : 0;
    if (loadedRev < this._idbRevision) return { found:false, migrated:false };
    if (loaded?.found === true || loaded?.found === false) this._fullNoteReadFailed = false;
    this._confirmedMissingPrimary = loaded?.found === false;
    if(recovering()&&!loaded?.found){
      this._commentClearTicket=null;
      this._snapshotState=SNAPSHOT_MISSING;
    }
    if (loaded?.found) {
      this._legacyMigrationSourceWasSeeded = loaded.meta?.migratedFromLocalStorage === true;
      this._migrationSource = null;
      this._authoritativeNotes = true;
      this._mirrorRefreshRequired = false;
      this._mirrorSeedFailed = false;
      this._pendingProjectMirror = null;
      if(this._mirrorSaveError===this.lastSaveError&&!this._localDirty.size&&!this._idbSnapshot.error)
        this.lastSaveError=null;
      this._mirrorSaveError=null;
      this._commentViewRevision = loadedRev;
      if(this._commentClearTicket&&!this._commentClearTicket.revision)this._commentClearTicket=null;
      this._commentFenceRevision = Math.max(loaded.meta?.lastClearRevision || (loaded.meta?.cleared ? loadedRev : 0), loaded.meta?.lastNoteReplacementRevision || 0);
      this._commentRevisions = loaded.commentRevisions instanceof Map ? new Map(loaded.commentRevisions) : new Map();
      for(const [dirtyKey,edit] of this._localDirty) if(edit.kind==='comments') {
        const value=loaded.entries?.comments?.get?.(edit.key) ?? null;
        this._commentCanonical.set(edit.key,value===null?null:String(value));
      }
      const tombstones = loaded.tombstones instanceof Map
        ? loaded.tombstones
        : new Map(Object.entries(loaded.tombstones || {}));
      if (loaded.meta?.cleared) {
        for (const kind of STORE_KINDS) {
          const map = this._mapForDelta(kind);
          for (const k of [...map.keys()]) {
            if (!this._localDirty.has(`${kind}:${k}`)) this._deleteRemoteVisibleEntry(map,k);
          }
        }
        this._snapshotState = SNAPSHOT_TOMBSTONE;
      } else {
        this._snapshotState = SNAPSHOT_VALID;
      }
      this._updateIdbRevision(loaded.meta?.revision);
      for (const kind of STORE_KINDS) {
        const map = this._mapForDelta(kind);
        const incoming = loaded.entries?.[kind];
        const incomingKeys = new Set();
        for (const [k, v] of iterEntries(incoming)) {
          const keyStr = String(k);
          incomingKeys.add(keyStr);
          const dirtyKey = `${kind}:${keyStr}`;
          if (this._localDirty.has(dirtyKey)) continue;
          if (tombstones.has(dirtyKey)) {
            this._deleteRemoteVisibleEntry(map,keyStr);
            continue;
          }
          this._setRemoteVisibleEntry(map,keyStr,String(v));
        }
        if (!loaded.meta?.cleared) {
          for (const k of [...map.keys()]) {
            if (!incomingKeys.has(k) && !this._localDirty.has(`${kind}:${k}`)) {
              this._deleteRemoteVisibleEntry(map,k);
            }
          }
        }
        for (const [tKey] of tombstones) {
          if (!tKey.startsWith(`${kind}:`) || this._localDirty.has(tKey)) continue;
          this._deleteRemoteVisibleEntry(map,tKey.slice(kind.length+1));
        }
      }
      // REG-NOTES-STRUCT-SYNC (#10282, tests/notes-idb.test.mjs): dirty
      // can mean an unrelated signature. Compare nested members against
      // their own base, including a deletion that leaves the list empty.
      if (!this._idbSnapshot.error && Array.isArray(loaded.meta?.structs)
          && (this._deferredSnapshot || JSON.stringify(this.structs) === JSON.stringify(this._idbSnapshot.structs))) {
        // #10290: if the insert won the race, keep both Original from
        // storage and Later from the editor. The latter still needs a save.
        let incoming;
        try {
          incoming = copyStructs(this._deferredSnapshot
            ? this._idb.mergeRecoveredStructs(this._idbSnapshot.structs, this.structs, loaded.meta)
            : loaded.meta.structs);
        } catch (error) {
          this._mirrorRefreshRequired = true;
          this._mirrorSaveError = this.lastSaveError = normalizeSaveError(error);
          this.onSaveError?.(this.lastSaveError);
          return {found:true, migrated:false, error:this.lastSaveError};
        }
        // TypeStore retains this array while an editor is open.
        this.structs.length = 0;
        for (const row of incoming) this.structs.push(row);
        this._idbSnapshot = { revision: loadedRev, structs: loaded.meta.structs };
      }
      if (typeof loaded.meta?.generation === 'string' && loaded.meta.generation) {
        this._snapshotGeneration = loaded.meta.generation;
      }
      // REG-NOTES-OWN-SEED-SUCCESSOR (tests/notes-idb.test.mjs):
      // a newer local draft remains dirty until a complete read sees the
      // exact receipt and predecessor row from our own committed seed.
      // Never rebase a held edit over a peer's changed primary or a clear.
      const seed = this._ownSeedReceipt;
      this._ownSeedReceipt = null;
      if (seed && seed.guard() && seed.epoch === this._commentClearEpoch &&
          seed.revision === loadedRev && !this._commentFenceRevision && !loaded.meta?.cleared) {
        for (const [dirtyKey, edit] of this._localDirty) {
          const prior = seed.rows.get(dirtyKey);
          if (!prior || (!edit.pendingSeed && edit.kind !== 'comments')) continue;
          if (prior.deleted ? tombstones.get(dirtyKey)?.rev !== seed.revision
            : loaded.entries?.[prior.kind]?.get?.(prior.key) !== prior.value) continue;
          if (edit.kind === 'comments' && this._commentRevisions.get(edit.key) !== seed.revision) continue;
          if (edit.pendingSeed && edit.kind === 'names') {
            edit.ownSeedWitness = { entryRevision: seed.revision, fenceRevision: this._commentFenceRevision };
          }
          edit.pendingSeed = false;
          if (edit.kind === 'comments' && edit.commentBasis) {
            edit.commentBasis.entryRevision = seed.revision;
            edit.commentBasis.fenceRevision = this._commentFenceRevision;
            edit.commentBasis.clearTicket = null;
            edit.commentBasis.witness = null;
          }
        }
      }
      // If another tab created the primary, only retry disjoint point edits.
      // putDelta checks the row and clear fence again in its own transaction.
      if (this.hasPendingPointWrites && !this._commentFenceRevision) {
        for (const [key, edit] of this._localDirty) {
          if (edit.pendingSeed && !loaded.entries?.[edit.kind]?.has?.(edit.key) && !tombstones.has(key))
            this._persistDelta(edit.kind, edit.key, edit.value, edit);
        }
        await this._idbQueue;
        if (this._disposed || seq !== this._hydrateSeq || !guard()) return { found:false, migrated:false };
      }
      this._durableOwnSeedNames.clear();
      this._refreshOrdinaryMemoJournal();
      if (!deferLegacyRecoveryCheck) this._restoreLegacyMigrationWarning();
      this._notifyChange('remote-sync', { source: 'idb-hydrate' });
      return { found: true, migrated: false };
    }
    let ordinaryJournal=this._refreshOrdinaryMemoJournal();
    if(this._ordinaryMemoNeedsLegacyReload&&!ordinaryJournal.error){
      if(this.dirty||this._localDirty.size||this._deferredSnapshot){
        ordinaryJournal={...ordinaryJournal,error:{code:'ORDINARY_MEMO_JOURNAL_READ',
          message:'Keep the local draft and reopen to check the previously inaccessible memo source.',recoveryRequired:true}};
      }else{
        // The constructor could not load the legacy source. A healthy
        // property retry is not a confirmed missing legacy primary until
        // that source has actually been loaded, without replacing drafts.
        this.load();
        this._legacyRows=this.count>0||this.structs.length>0;
        ordinaryJournal=this._refreshOrdinaryMemoJournal();
        if(!ordinaryJournal.error)this._ordinaryMemoNeedsLegacyReload=false;
      }
    }
    if(ordinaryJournal.error && (ordinaryJournal.records.length ||
        ordinaryJournal.error.code==='ORDINARY_MEMO_JOURNAL_READ')) {
      // An unreadable first receipt can make the record list empty; that
      // is not evidence that no confirmed ordinary recovery copy exists.
      // Never seed a possibly stale fallback into a missing IDB primary.
      this._confirmedMissingPrimary=false;
      // REG-MIGRATION-READ: unreadable ordinary recovery receipts are
      // themselves part of the migration source. Preserve the existing
      // diagnostic distinction between denied reads and concurrent edits.
      if(ordinaryJournal.error.code==='ORDINARY_MEMO_JOURNAL_READ')
        recordFallback('names:migration-source-read',ordinaryJournal.error);
      this._mirrorSaveError=this.lastSaveError=ordinaryJournal.error;
      this.onSaveError?.(ordinaryJournal.error);
      return {found:false,migrated:false,error:ordinaryJournal.error};
    }
    if(!ordinaryJournal.error && this._mirrorSaveError===this.lastSaveError &&
        this.lastSaveError?.code?.startsWith('ORDINARY_MEMO_JOURNAL_') && !this.dirty&&!this._localDirty.size){
      this._mirrorSaveError=this.lastSaveError=null;
      this.onSaveSuccess?.();
    }
    if (this._legacyReadError) {
      this._confirmedMissingPrimary = false;
      const error = { code: this._legacyReadError, message: this._snapshotLoadError?.message || 'Incomplete local notes read', recoveryRequired: true };
      this._mirrorSaveError = this.lastSaveError = error;
      this.onSaveError?.(error);
      return { found:false, migrated:false, error };
    }
    // #10290 (tests/notes-idb.test.mjs): a read-only miss after a failed
    // migration must not authorize an older mirror to replace local rows.
    // A held point edit is not a standalone legacy snapshot.
    const pendingPoints = this.hasPendingMirrorEdits;
    const hasLocalRows = pendingPoints ? this._legacyRows : this.count > 0 || this.structs.length > 0;
    if (hasLocalRows && !migrate) this._confirmedMissingPrimary = false;
    const hasLocalData = hasLocalRows || (!pendingPoints && this._snapshotState === SNAPSHOT_VALID);
    if (hasLocalData && migrate && this.canRestoreNotesFromMirror) {
      try {
        const structs = copyStructs(this.structs);
        const source = this._migrationSource;
        // Automatic localStorage migration obeys the same atomic seed rule.
        const res = await this.restoreNotesFromMirror({ ...this._snapshotObject(), structs, migratedFromLocalStorage:true }, { guard, migration:true });
        if (this._disposed) return { found:false, migrated:false };
        // A competing IDB seed owns its own cleanup. If the legacy source
        // changed after our commit, preserve it and surface the conflict.
        if (!res.seeded && (res.primaryPresent || res.error)) {
          return { found:res.primaryPresent===true, migrated:false, ...(res.error ? { error:res.error } : {}) };
        }
        // REG-ORDINARY-LEGACY-RETAINED: copying a legacy memo into IDB
        // does not authorize deleting the legacy delta. A peer may write
        // that same key between compare and remove; localStorage has no CAS.
        // Retain ordinary memo rows and remember a complete observed memo
        // value so a later divergence raises a separate recovery reminder.
        if (res.seeded && source) this._legacyMigrationSourceWasSeeded = true;
        const retainedMemos = res.seeded && source ? this._readLegacyMemoRecoverySnapshot() : null;
        let sourceUncertain=!this._sameMigrationSource(source);
        if(res.seeded&&source&&!sourceUncertain){
          sourceUncertain=!retainedMemos||!this._clearDeltas(source).ok;
          const hasOrdinarySource=retainedMemos&&(Object.keys(retainedMemos.comments).length||
            [...retainedMemos.observed.keys()].some(k=>k.startsWith(this._deltaPrefix+'comments.')));
          if(!sourceUncertain&&hasOrdinarySource&&!this._rememberRetainedLegacyMemos(retainedMemos)){
            // A committed, unchanged primary is not a failed save merely
            // because an old/read-only browser denies recovery metadata.
            // Keep the separate warning; actual source uncertainty still
            // follows the conflict path below.
            sourceUncertain=!this._sameLegacyMemoRecoverySource(retainedMemos.observed);
            if(!sourceUncertain){
              const warning=this._markLegacyMigrationRecovery();
              this.onSaveError?.(warning);
            }
          }
        }
        if (sourceUncertain) {
          this._deltaScanComplete = false;
          this._confirmedMissingPrimary = false;
          const error = res.seeded ? this._markLegacyMigrationRecovery()
            : { code:'DELTA_SCAN_INCOMPLETE', message:'Legacy notes changed during migration', recoveryRequired:true };
          this._mirrorSaveError = this.lastSaveError = error;
          this.onSaveError?.(error);
          return { found:false, migrated:!!res.seeded, error };
        }
        return { found:false, migrated:!!res.seeded };
      } catch (error) {
        this.lastSaveError = normalizeSaveError(error);
        this.onSaveError?.(this.lastSaveError);
        return { found: false, migrated: false, error: this.lastSaveError };
      }
    }
    // #10290: a confirmed miss after an error can unblock a pending backup
    // restore too. Ordinary empty reads must not trigger another restore.
    if (recoveringRead && loaded?.found === false) {
      // REG-ORDINARY-EMPTY-RETRY: a complete, confirmed empty primary with
      // no pending work has recovered; keep all other unresolved failures.
      if (!this.needsMirrorSeedRecovery && !hasLocalData && !this._localDirty.size &&
          !this._deferredSnapshot && !this.dirty && this._mirrorSaveError === this.lastSaveError) {
        this.lastSaveError = null;
        this._mirrorSaveError = null;
        this.onSaveSuccess?.();
      }
      this._notifyChange('remote-sync', { source: 'idb-hydrate' });
    }
    return { found: false, migrated: false };
  }

  /* ── タブ間同期受信 ───────────────────────────────────── */

  _mergeRemoteSnapshot(o, { replace = false } = {}) {
    if (!o || typeof o !== 'object') return;
    if (o.cleared === true) {
      for (const kind of STORE_KINDS) {
        const map = this._mapForDelta(kind);
        for (const k of [...map.keys()]) {
          if (!this._localDirty.has(`${kind}:${k}`)) this._deleteRemoteVisibleEntry(map,k);
        }
      }
      if (!this.dirty) this.structs = [];
      this._snapshotState = SNAPSHOT_TOMBSTONE;
      if (typeof o.generation === 'string' && o.generation) this._snapshotGeneration = o.generation;
      return;
    }
    for (const kind of STORE_KINDS) {
      const map = this._mapForDelta(kind);
      const section = o[kind];
      const remoteObj = section && typeof section === 'object' && !Array.isArray(section) ? section : {};
      if (replace) {
        const incoming=Object.entries(remoteObj).map(([k,v])=>[k,String(v)]);
        if(map.size!==incoming.length || incoming.some(([k,v])=>!map.has(k)||map.get(k)!==v))this._remoteVisibleRevision++;
        map.clear();
        for (const [k,v] of incoming) map.set(k,v);
      } else {
        for (const k of [...map.keys()]) {
          if (!Object.prototype.hasOwnProperty.call(remoteObj, k) && !this._localDirty.has(`${kind}:${k}`)) {
            this._deleteRemoteVisibleEntry(map,k);
          }
        }
        for (const [k, v] of Object.entries(remoteObj)) {
          if (!this._localDirty.has(`${kind}:${k}`)) this._setRemoteVisibleEntry(map,k,String(v));
        }
      }
    }
    if (Array.isArray(o.structs) && (replace || !this.dirty || this.structs.length === 0)) {
      this.structs = o.structs.slice();
    }
    this._snapshotState = SNAPSHOT_VALID;
    if (typeof o.generation === 'string' && o.generation) this._snapshotGeneration = o.generation;
  }

  _handleStorageEvent(event) {
    if (this._disposed || !this.id || !event) return;
    const changedKey = event.key;
    if (ordinaryMemoJournalKey(this.id,changedKey)) {
      this._refreshOrdinaryMemoJournal();
      this._notifyChange('ordinary-memo-recovery');
      return;
    }
    if (changedKey === this._pingKey) {
      if (!event.newValue) return;
      let ping = null;
      try {
        ping = JSON.parse(event.newValue);
        if (ping?.tabId === this._tabId) return;
      } catch { recordFallback('names:catch_L675'); /* treat as external ping */ }
      if (this._useIdb) {
        if (ping && ping.idbRev != null && Number.isFinite(ping.idbRev) && ping.idbRev <= this._idbRevision) {
          return;
        }
        void this.hydrateFromIdb();
      }
      return;
    }
    if (changedKey === PREFIX + this.id || changedKey?.startsWith(this._deltaPrefix + 'comments.'))
      this._refreshOrdinaryMemoJournal();
    if (this._useIdb) {
      if (this._authoritativeNotes && (changedKey === PREFIX + this.id ||
          changedKey?.startsWith(this._deltaPrefix + 'comments.') ||
          changedKey === this._legacyRecoveryMarkerKey() || changedKey === this._legacyMemoRetainedKey())) {
        const previous = this._legacyMigrationRecoveryError?.code;
        this._restoreLegacyMigrationWarning();
        if (previous !== this._legacyMigrationRecoveryError?.code)
          this._notifyChange('legacy-memo-recovery');
      }
      return;
    }
    // REG-ORDINARY-NOTICE: only apply a notification still represented
    // by durable storage; delayed duplicate deliveries can be older than
    // a newer local commit or a subsequent clear/compaction.
    if (changedKey === PREFIX + this.id || (this._deltaPrefix && changedKey?.startsWith?.(this._deltaPrefix))) {
      try { if (this._storage()?.getItem(changedKey) !== event.newValue) return; }
      catch (error) { recordFallback('names:ordinary-notice-read',error); return; }
    }
    if (changedKey === PREFIX + this.id) {
      if (!event.newValue) return;
      try {
        const o = JSON.parse(event.newValue);
        this._validatePayload(o);
        if (o.generation && o.generation === this._snapshotGeneration) return;
        const prevGeneration = this._snapshotGeneration;
        this._mergeRemoteSnapshot(o);
        if (this._snapshotGeneration !== prevGeneration) {
          this._deltaBytes.clear();
          this._deltaTotalBytes = 0;
        }
        if (o.cleared === true && this._localDirty.size === 0) this.dirty = false;
        this._snapshotBytes = new TextEncoder().encode(event.newValue).byteLength;
        this._notifyChange('remote-sync', { op: o.cleared ? 'clear' : 'save', generation: o.generation || null });
      } catch { recordFallback('names:catch_L700'); /* ignore malformed remote event */ }
      return;
    }
    if (this._deltaPrefix && typeof changedKey === 'string' && changedKey.startsWith(this._deltaPrefix)) {
      if (!event.newValue) return;
      try {
        const delta = JSON.parse(event.newValue);
        if (!delta || typeof delta !== 'object') return;
        const map = this._mapForDelta(delta.kind);
        if (!map || typeof delta.key !== 'string') return;
        if (delta.generation != null && this._snapshotGeneration != null && delta.generation !== this._snapshotGeneration) return;
        const dirtyKey = `${delta.kind}:${delta.key}`;
        if (delta.deleted) this._deleteRemoteVisibleEntry(map,delta.key);
        else this._setRemoteVisibleEntry(map,delta.key,String(delta.value ?? ''));
        this._localDirty.delete(dirtyKey);
        const remoteBytes = new TextEncoder().encode(event.newValue).byteLength;
        const prevDeltaBytes = this._deltaBytes.get(changedKey) || 0;
        this._deltaBytes.set(changedKey, remoteBytes);
        this._deltaTotalBytes += remoteBytes - prevDeltaBytes;
        this._notifyChange('remote-sync', {
          op: 'delta',
          kind: delta.kind,
          key: delta.key,
          value: delta.deleted ? null : String(delta.value ?? ''),
        });
      } catch { recordFallback('names:catch_L725'); /* ignore malformed remote delta */ }
    }
  }

  _handleBroadcastMessage(msg) {
    if (this._disposed || !msg || typeof msg !== 'object') return;
    if (msg.tabId === this._tabId || msg.storeId !== this.id) return;
    if (!this._useIdb) {
      try {
        const storage = this._storage();
        const primary = JSON.parse(storage?.getItem(PREFIX + this.id) || 'null');
        if (!primary || (primary.generation ?? null) !== (msg.generation ?? null)) return;
        if (msg.op === 'delta') {
          const row = JSON.parse(storage?.getItem(this._deltaKey(msg.kind,msg.key)) || 'null');
          if (primary.cleared || !row || row.kind !== msg.kind || row.key !== msg.key ||
              (row.generation ?? null) !== (msg.generation ?? null) ||
              Boolean(row.deleted) !== Boolean(msg.deleted || msg.value == null) ||
              (!row.deleted && String(row.value ?? '') !== String(msg.value ?? ''))) return;
        } else if (msg.op === 'clear' && !primary.cleared) return;
        else if (msg.op === 'save' && primary.cleared) return;
      } catch (error) { recordFallback('names:ordinary-notice-read',error); return; }
    }
    if (this._useIdb && msg.op==='delta' && msg.kind==='comments') {
      if (typeof msg.key!=='string') return;
      // An unversioned localStorage notice is not a primary receipt.
      if (!Number.isSafeInteger(msg.idbRev) || !Number.isSafeInteger(msg.commentFenceRevision)
          || msg.commentFenceRevision!==this._commentFenceRevision || msg.idbRev<this._idbRevision) {
        void this._idbQueue.then(()=>this.hydrateFromIdb());
        return;
      }
      if(msg.idbRev<=(this._commentRevisions.get(msg.key)||0))return;
      this._commentRevisions.set(msg.key,msg.idbRev);
      this._authoritativeNotes=true;
      this._updateIdbRevision(msg.idbRev);
      const value=msg.deleted||msg.value==null?null:String(msg.value);
      if(this._localDirty.has('comments:'+msg.key)) this._commentCanonical.set(msg.key,value);
      else if(value===null)this._deleteRemoteVisibleEntry(this.comments,msg.key);
      else this._setRemoteVisibleEntry(this.comments,msg.key,value);
      this._notifyChange('remote-sync',{op:'delta',kind:'comments',key:msg.key,value});
      return;
    }
    if (msg.op === 'delta') {
      const map = this._mapForDelta(msg.kind);
      if (!map || typeof msg.key !== 'string') return;
      if (msg.deleted || msg.value == null) this._deleteRemoteVisibleEntry(map,msg.key);
      else this._setRemoteVisibleEntry(map,msg.key,String(msg.value));
      this._localDirty.delete(`${msg.kind}:${msg.key}`);
      if (!this._useIdb && this._deltaPrefix) {
        const storageKey = this._deltaKey(msg.kind, msg.key);
        let raw = null;
        try { raw = this._storage()?.getItem?.(storageKey) ?? null; } catch { raw = null; }
        const remoteBytes = raw != null
          ? new TextEncoder().encode(raw).byteLength
          : new TextEncoder().encode(JSON.stringify({
            kind: msg.kind,
            key: msg.key,
            deleted: Boolean(msg.deleted || msg.value == null),
            generation: msg.generation ?? this._snapshotGeneration,
            ...(msg.deleted || msg.value == null ? {} : { value: String(msg.value) }),
          })).byteLength;
        const prevDeltaBytes = this._deltaBytes.get(storageKey) || 0;
        this._deltaBytes.set(storageKey, remoteBytes);
        this._deltaTotalBytes += remoteBytes - prevDeltaBytes;
      }
      if (Number.isFinite(msg.idbRev)) this._updateIdbRevision(msg.idbRev);
      this._notifyChange('remote-sync', {
        op: 'delta',
        kind: msg.kind,
        key: msg.key,
        value: msg.deleted || msg.value == null ? null : String(msg.value),
      });
      return;
    }
    if (msg.op === 'clear') {
      if (this._useIdb && (!Number.isSafeInteger(msg.idbRev)||msg.idbRev<this._idbRevision)) {
        void this._idbQueue.then(()=>this.hydrateFromIdb());
        return;
      }
      const visibleCount=this.count;
      const commentDrafts = this._useIdb ? [...this._localDirty].filter(([,edit])=>edit.kind==='comments') : [];
      if(this._useIdb){
        this._commentRevisions.clear();
        this._commentFenceRevision=msg.idbRev;
        this._commentViewRevision=msg.idbRev;
      }
      this.names.clear();
      this.comments.clear();
      this.vars.clear();
      this.types.clear();
      this._localDirty.clear();
      if (!this._idbSnapshot.error) {
        // REG-NOTES-STRUCT-SYNC: invalidate the open editor's rows too.
        this.structs.length = 0;
        this.dirty = false;
        this._idbSnapshot = { revision: msg.idbRev ?? 0, structs: [] };
      }
      if(commentDrafts.length){
        for(const [key,edit] of commentDrafts){
          this._localDirty.set(key,edit);
          if(edit.value!==null)this.comments.set(edit.key,edit.value);
          this._commentCanonical.set(edit.key,null);
        }
        this._saveFailure('NOTES_COMMENT_CONFLICT',new Error('Another editor cleared these notes; local text remains a draft.'));
      }
      this._snapshotState = SNAPSHOT_TOMBSTONE;
      const prevGeneration = this._snapshotGeneration;
      if (typeof msg.generation === 'string' && msg.generation) this._snapshotGeneration = msg.generation;
      if (this._snapshotGeneration !== prevGeneration || !prevGeneration) {
        this._deltaBytes.clear();
        this._deltaTotalBytes = 0;
      }
      if (Number.isFinite(msg.idbRev)) this._updateIdbRevision(msg.idbRev);
      if(this.count!==visibleCount)this._remoteVisibleRevision++;
      this._notifyChange('remote-sync', { op: 'clear', generation: msg.generation || null });
      return;
    }
    if (msg.op === 'save') {
      if (this._useIdb) {
        void this.hydrateFromIdb();
        return;
      }
      const prevGeneration = this._snapshotGeneration;
      if (msg.snapshot) {
        this._mergeRemoteSnapshot(msg.snapshot, { replace: Boolean(msg.replace) });
      } else {
        const storage = this._storage();
        try {
          const raw = storage?.getItem(PREFIX + this.id);
          if (raw) {
            const o = JSON.parse(raw);
            this._validatePayload(o);
            this._mergeRemoteSnapshot(o, { replace: Boolean(msg.replace) });
          }
        } catch { recordFallback('names:catch_L800'); /* ignore */ }
      }
      if (this._snapshotGeneration !== prevGeneration) {
        this._deltaBytes.clear();
        this._deltaTotalBytes = 0;
      }
      this._notifyChange('remote-sync', { op: 'save', generation: msg.generation || null });
    }
  }

  /* ── 読み書き ─────────────────────────────────────────── */

  _applyPayload(o) {
    for (const [k, v] of Object.entries(o.names || {})) this.names.set(k, v);
    for (const [k, v] of Object.entries(o.comments || {})) this.comments.set(k, v);
    for (const [k, v] of Object.entries(o.vars || {})) this.vars.set(k, v);
    for (const [k, v] of Object.entries(o.types || {})) this.types.set(k, v);
    this.structs = Array.isArray(o.structs) ? o.structs : [];
  }

  _validatePayload(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('invalid-notes-snapshot');
    if (Object.prototype.hasOwnProperty.call(o, 'generation') &&
        (typeof o.generation !== 'string' || !o.generation)) {
      throw new Error('invalid-notes-snapshot');
    }
    if (o.cleared === true) return;
    for (const field of STORE_KINDS) {
      const value = o[field];
      if (value != null && (typeof value !== 'object' || Array.isArray(value))) {
        throw new Error('invalid-notes-snapshot');
      }
    }
    if (o.structs != null && !Array.isArray(o.structs)) throw new Error('invalid-notes-snapshot');
  }

  _snapshotFailure(state, error) {
    this._snapshotState = state;
    this._snapshotBytes = 0;
    this._snapshotGeneration = null;
    this._snapshotLoadError = error || null;
    this.lastSaveError = {
      code: state === SNAPSHOT_UNAVAILABLE ? 'SNAPSHOT_READ_ERROR' : 'INVALID_SNAPSHOT',
      message: error?.message || String(error || ''),
    };
  }

  load() {
    this._ordinaryMemoAdoptedRecovery=null;
    this._ordinaryLegacyImportWitness=null;
    this._legacyCandidateSourceRaw=null;
    this._legacyCandidateMemoSnapshot=null;
    if (!this.id) return;
    const storage = this._storage();
    if (!storage) {
      // #10298 REG-SESSION-ONLY-OWNER: reappearance of an ambient adapter
      // cannot turn an unattempted primary read into a confirmed miss.
      if (!this._useIdb && !this.memoryOnly && !this.hasSessionOnlyNotesMirror) {
        this._snapshotFailure(SNAPSHOT_UNAVAILABLE, new Error('Note storage unavailable'));
      }
      return;
    }
    this._cleanupPending = false;
    let raw = null;
    try { raw = storage.getItem(PREFIX + this.id); }
    catch (error) {
      this._snapshotFailure(SNAPSHOT_UNAVAILABLE, error);
      this._loadDeltas({ apply: false });
      return;
    }
    this._migrationSource = this._useIdb && raw !== null ? { raw, deltas:new Map() } : null;
    if (raw !== null) {
      try {
        const bytes = new TextEncoder().encode(raw).byteLength;
        const o = JSON.parse(raw);
        this._validatePayload(o);
        const generation = typeof o.generation === 'string' ? o.generation : null;
        if (o && o.cleared === true) {
          this._snapshotBytes = bytes;
          this._snapshotState = SNAPSHOT_TOMBSTONE;
          this._snapshotGeneration = generation;
          this._snapshotLoadError = null;
          this.dirty = false; this.lastSaveError = null; this.lastMutationSaved = true;
          this.migratedFrom = null; this.legacyCandidate = null;
          this._loadDeltas({ apply: false });
          return;
        }
        this._applyPayload(o || {});
        this._snapshotBytes = bytes;
        this._snapshotState = SNAPSHOT_VALID;
        this._snapshotGeneration = generation;
        this._snapshotLoadError = null;
        this.lastSaveError = null;
        this.lastMutationSaved = true;
        this._loadDeltas();
      } catch (error) {
        // A raw byte count is only durable after decode and apply both succeed.
        // Keep the unreadable primary and any deltas untouched for explicit
        // recovery; ordinary mutations must not fall through to delta writes.
        this._snapshotFailure(SNAPSHOT_INVALID, error);
        this._loadDeltas({ apply: false });
      }
      return;
    }
    this._snapshotState = SNAPSHOT_MISSING;
    this._snapshotBytes = 0;
    this._snapshotGeneration = null;
    this._snapshotLoadError = null;
    this.lastSaveError = null;
    this._loadDeltas({ apply: false });
    for (const old of this.legacyIds) {
      let legacyRaw = null;
      try { legacyRaw = storage.getItem(PREFIX + old); }
      catch (error) {
        this._snapshotFailure(SNAPSHOT_UNAVAILABLE, error);
        return;
      }
      if (!legacyRaw) continue;
      try {
        const payload = JSON.parse(legacyRaw);
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.cleared === true) continue;
        this.legacyCandidate = { sourceId: old, payload };
        this._legacyCandidateSourceRaw=legacyRaw;
        // The ordinary memo projection includes matching point overlays,
        // not merely the old base JSON presented by a weak identity. Bind
        // it to this preview and refuse a changed or unreadable source.
        if (!this._useIdb && !this.memoryOnly) {
          const snapshot=this._readLegacyMemoRecoverySnapshot({sourceId:old});
          if (snapshot?.observed.get(PREFIX+old)===legacyRaw) {
            this._legacyCandidateMemoSnapshot=snapshot;
            if (payload.comments || Object.keys(snapshot.comments).length) payload.comments=snapshot.comments;
          }
        }
        return;
      } catch { continue; }
    }
  }

  _sameOrdinaryLegacyImportSource(witness) {
    const storage=this._storage();
    try {
      return !!storage&&!!witness.sourceObserved&&
        storage.getItem(PREFIX+witness.sourceId)===witness.sourceRaw&&
        this._sameLegacyMemoRecoverySource(witness.sourceObserved,witness.sourceId)&&
        storage.getItem(PREFIX+this.id)===witness.destinationRaw;
    }catch(error){recordFallback('names:ordinary-legacy-import-read',error);return false;}
  }

  importLegacyCandidate({ save = true } = {}) {
    const candidate = this.legacyCandidate;
    if (!candidate?.payload) return false;
    // #478 / #2572: explicit weak-identity import authorizes ordinary
    // memo changes, not overwriting a newly created current primary.
    const ordinary=!this._useIdb&&!this.memoryOnly;
    const beforeMemos=ordinary?new Map(this.comments):null;
    if(ordinary){
      const witness={sourceId:candidate.sourceId,sourceRaw:this._legacyCandidateSourceRaw,
        sourceObserved:this._legacyCandidateMemoSnapshot?.observed,destinationRaw:null};
      if(!this._sameOrdinaryLegacyImportSource(witness))
        return this._saveFailure('DELTA_SCAN_INCOMPLETE',null,{recoveryRequired:true});
      this._ordinaryLegacyImportWitness=witness;
    }
    this._applyPayload(candidate.payload);
    if(beforeMemos){
      for(const [key,value] of this.comments){
        const before=beforeMemos.get(key)??null;
        if(before===value)continue;
        this._markLocalDirty('comments',key,value);
        this._localDirty.get('comments:'+key).ordinaryMemoBefore=before;
      }
    }
    this.dirty = true;
    if (save && !this.save()) return false;
    this.migratedFrom = candidate.sourceId;
    this.legacyCandidate = null;
    return true;
  }

  _mapForDelta(kind) {
    return kind === 'names' ? this.names : kind === 'comments' ? this.comments : kind === 'vars' ? this.vars : kind === 'types' ? this.types : null;
  }

  _deltaKey(kind, recordKey) {
    return `${this._deltaPrefix}${encodeURIComponent(kind)}.${encodeURIComponent(String(recordKey))}`;
  }

  _loadDeltas({ apply = true, preserveRecoveryKeys = null } = {}) {
    this._deltaScanComplete = true;
    const storage = this._storage();
    if (!this._deltaPrefix || !storage) return { complete: true };
    this._deltaBytes.clear(); this._deltaTotalBytes = 0;
    this._unreadableDeltaKeys.clear();
    const keys = [];
    try {
      for (let index = 0; index < storage.length; index++) {
        const storageKey = storage.key(index);
        if (storageKey?.startsWith(this._deltaPrefix)) keys.push(storageKey);
      }
    } catch {
      this._deltaScanComplete = false;
      return { complete: false };
    }
    keys.sort();
    // One unreadable delta must not abandon the rest of the overlay: each
    // record is decoded and applied independently, and a malformed record is
    // skipped on its own so later valid deltas still restore (issue #6307).
    for (const storageKey of keys) {
      let raw = null;
      try { raw = storage.getItem(storageKey); }
      catch {
        this._unreadableDeltaKeys.add(storageKey);
        this._deltaScanComplete = false;
        continue;
      }
      if (raw == null) continue;
      this._migrationSource?.deltas.set(storageKey, raw);
      const preserve = preserveRecoveryKeys?.get(storageKey) === raw;
      try {
        const bytes = new TextEncoder().encode(raw).byteLength;
        this._deltaBytes.set(storageKey, bytes); this._deltaTotalBytes += bytes;
        const delta = JSON.parse(raw);
        const hasGeneration = !!delta && typeof delta === 'object' &&
          Object.prototype.hasOwnProperty.call(delta, 'generation');
        const generation = hasGeneration ? delta.generation : null;
        if (hasGeneration && (typeof generation !== 'string' || !generation)) {
          this._unreadableDeltaKeys.add(storageKey);
          this._deltaScanComplete = false;
          continue;
        }
        if (this._snapshotState === SNAPSHOT_MISSING) {
          if (!preserve) {
            this._unreadableDeltaKeys.add(storageKey);
            this._deltaScanComplete = false;
          }
          continue;
        }
        // A missing generation belongs to the pre-generation format. It is
        // replayable only while the base is also legacy; a committed base
        // with an exact generation ignores all older overlays.
        if (generation !== this._snapshotGeneration) {
          // A delta found without a base has no safe generation to bind to.
          // Keep it as recovery evidence rather than compacting it away.
          if (this._snapshotGeneration == null && generation != null) {
            if (!preserve) {
              this._unreadableDeltaKeys.add(storageKey);
              this._deltaScanComplete = false;
            }
          }
          continue;
        }
        if (!apply) continue;
        const map = this._mapForDelta(delta?.kind);
        if (!map || typeof delta?.key !== 'string') {
          this._unreadableDeltaKeys.add(storageKey);
          this._deltaScanComplete = false;
          continue;
        }
        if (delta.deleted) map.delete(delta.key); else map.set(delta.key, String(delta.value ?? ''));
      } catch {
        // Keep malformed raw bytes accounted and block a full rewrite. A
        // later explicit recovery can decide what to do with this evidence.
        this._unreadableDeltaKeys.add(storageKey);
        this._deltaScanComplete = false;
      }
    }
    return { complete: this._deltaScanComplete };
  }

  /**
   * Optimistic Concurrency Control (OCC) pre-write merge for localStorage mode:
   * Before overwriting PREFIX + this.id, re-read the persisted base snapshot
   * and any live deltas for that base's generation. Remote additions/edits on
   * keys not locally modified are preserved, while `_localDirty` (including
   * local deletion tombstones) wins for keys edited in this tab.
   */
  _mergeStorageBeforeSave(storage) {
    if (!storage || !this.id) return false;
    // REG-ORDINARY-COMPACTION: no publish or cleanup until the whole
    // localStorage source is readable. An unread peer delta may be its only copy.
    let remoteRaw = null, remote = null;
    const rows = [];
    try {
      remoteRaw = storage.getItem(PREFIX + this.id);
      if (remoteRaw !== null) {
        remote = JSON.parse(remoteRaw);
        this._validatePayload(remote);
      }
      if (this._deltaPrefix) {
        for (let i = 0; i < storage.length; i++) {
          const sk = storage.key(i);
          if (!sk?.startsWith(this._deltaPrefix)) continue;
          const raw = storage.getItem(sk);
          if (raw === null) return false;
          // An explicit committed clear superseded every older overlay,
          // including malformed bytes left by a failed cleanup. They must not
          // block the checked first ordinary save after that clear.
          if (remote?.cleared === true) continue;
          const delta = JSON.parse(raw);
          if (!delta || typeof delta !== 'object' || !this._mapForDelta(delta.kind) || typeof delta.key !== 'string') return false;
          rows.push({sk,raw,delta});
        }
      }
    } catch (error) { recordFallback('names:ordinary-compaction-read',error); return false; }
    let remoteGen = this._snapshotGeneration;
    let remoteChanged = false;
    if (remote !== null) {
      try {
        const parsedGen = typeof remote.generation === 'string' ? remote.generation : null;
        if (parsedGen !== this._snapshotGeneration) {
          remoteChanged = true;
          remoteGen = parsedGen;
          if (remote.cleared === true) {
            for (const kind of STORE_KINDS) {
              const map = this._mapForDelta(kind);
              for (const k of [...map.keys()]) {
                if (!this._localDirty.has(`${kind}:${k}`)) map.delete(k);
              }
            }
          } else {
            for (const kind of STORE_KINDS) {
              const map = this._mapForDelta(kind);
              const section = remote[kind];
              const remoteObj = section && typeof section === 'object' && !Array.isArray(section) ? section : {};
              for (const k of [...map.keys()]) {
                if (!Object.prototype.hasOwnProperty.call(remoteObj, k) && !this._localDirty.has(`${kind}:${k}`)) {
                  map.delete(k);
                }
              }
              for (const [k, v] of Object.entries(remoteObj)) {
                if (!this._localDirty.has(`${kind}:${k}`)) map.set(k, String(v));
              }
            }
            if (Array.isArray(remote.structs) && (!this.dirty || this.structs.length === 0)) {
              this.structs = remote.structs.slice();
            }
          }
        }
      } catch (error) { recordFallback('names:ordinary-compaction-merge',error); return false; }
    }
    // Incorporate only the fully read source in deterministic key order.
    rows.sort((a,b) => a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0);
    for (const {sk,raw,delta} of rows) {
      if (!this._deltaBytes.has(sk)) {
        try {
          const bytes = new TextEncoder().encode(raw).byteLength;
          this._deltaBytes.set(sk, bytes);
          this._deltaTotalBytes += bytes;
        } catch { recordFallback('names:catch_L1084'); /* ignore */ }
      }
      try {
        const deltaGen = Object.prototype.hasOwnProperty.call(delta, 'generation') ? delta.generation : null;
        if (deltaGen !== remoteGen) continue;
        const map = this._mapForDelta(delta.kind);
        if (!map || typeof delta.key !== 'string') continue;
        const dirtyKey = `${delta.kind}:${delta.key}`;
        if (this._localDirty.has(dirtyKey)) continue;
        if (delta.deleted) {
          if (remoteChanged || map.has(delta.key)) map.delete(delta.key);
        } else {
          map.set(delta.key, String(delta.value ?? ''));
        }
      } catch (error) { recordFallback('names:ordinary-compaction-delta',error); return false; }
    }
    return true;
  }

  /**
   * Structural revalidation for a delta record that was unreadable at load
   * time (#7160): mirrors the _loadDeltas decode boundary. Returns false when
   * the record still fails the boundary, `current` for a live record that
   * needs a fresh ordered reload, `reconstructable` for a valid delta that
   * can be adopted by explicit recovery, and `ignorable` for stale evidence
   * that the current base already supersedes.
   */
  _isUnreadableDeltaRecord(raw) {
    try {
      const delta = JSON.parse(raw);
      if (!delta || typeof delta !== 'object') return false;
      const hasGeneration = Object.prototype.hasOwnProperty.call(delta, 'generation');
      if (hasGeneration && (typeof delta.generation !== 'string' || !delta.generation)) return false;
      const map = this._mapForDelta(delta.kind);
      if (!map || typeof delta.key !== 'string') return false;
      const generation = hasGeneration ? delta.generation : null;
      if (this._snapshotState === SNAPSHOT_MISSING) return 'reconstructable';
      if (this._snapshotState !== SNAPSHOT_VALID) return 'current';
      if (generation !== this._snapshotGeneration) {
        // A committed generation makes all other well-formed overlays stale;
        // they cannot affect a normal reload and may be collected safely.
        if (this._snapshotGeneration != null) return 'ignorable';
        // A generated overlay without a generated base can be adopted only by
        // explicit recovery after the complete set of deltas is revalidated.
        return 'reconstructable';
      }
      return 'current';
    } catch {
      return false;
    }
  }

  /**
   * Quarantine (or explicitly discard) only delta records that failed the
   * structural read/parse/schema boundary. Readable deltas remain intact, and
   * a successful recovery re-enables full snapshot compaction without using
   * clear() as a destructive escape hatch.
   */
  recoverUnreadableDeltas({ quarantine = true } = {}) {
    const storage = this._storage();
    if (!this._deltaPrefix || !storage) return true;
    // A failed scan with no per-key evidence may have skipped valid overlay
    // records before this instance could apply them. A metadata-only retry
    // cannot establish that this in-memory view incorporated those records.
    const priorScanIncompleteWithoutKeys = !this._deltaScanComplete &&
      this._unreadableDeltaKeys.size === 0;
    const pending = [...this._unreadableDeltaKeys];
    const failed = [];
    const reloadRequired = [];
    const priorAdoption=this._ordinaryMemoAdoptedRecovery;
    const retainedAdoption=priorAdoption&&this._sameAdoptedMemoRecoverySource(priorAdoption)?priorAdoption:null;
    const reconstructed = new Map(retainedAdoption?.rows);
    let adoptionBaseRead=!!retainedAdoption,adoptionBaseRaw=retainedAdoption?.baseRaw??null;
    this._ordinaryMemoAdoptedRecovery=null;
    const dirtyAtStart = this.dirty;
    const quarantinePrefix = PREFIX + this.id + '.quarantine.';
    for (const storageKey of pending) {
      let raw = null;
      try { raw = storage.getItem(storageKey); }
      catch { failed.push(storageKey); continue; }
      if (raw == null) continue;
      const status = this._isUnreadableDeltaRecord(raw);
      if (status === 'current') {
        // Repaired live record (transient read failure at load time): it stays
        // live. Recovery is blocked with an explicit reload requirement — the
        // caller must re-read the store so the record is incorporated in
        // normal delta order; deleting it here would destroy live evidence.
        if (!this._deltaBytes.has(storageKey)) {
          try {
            const bytes = new TextEncoder().encode(raw).byteLength;
            this._deltaBytes.set(storageKey, bytes); this._deltaTotalBytes += bytes;
          } catch { failed.push(storageKey); continue; }
        }
        reloadRequired.push(storageKey);
        continue;
      }
      if (status === 'reconstructable') {
        if(!adoptionBaseRead){
          try{
            adoptionBaseRaw=storage.getItem(PREFIX+this.id);
            adoptionBaseRead=true;
          }catch(error){recordFallback('names:ordinary-adopted-recovery-read',error);failed.push(storageKey);continue;}
        }
        if (dirtyAtStart) {
          failed.push(storageKey);
          continue;
        }
        try {
          const delta = JSON.parse(raw);
          const map = this._mapForDelta(delta.kind);
          if (!map || typeof delta.key !== 'string') {
            failed.push(storageKey);
            continue;
          }
          if (delta.deleted) map.delete(delta.key);
          else map.set(delta.key, String(delta.value ?? ''));
          reconstructed.set(storageKey, raw);
          continue;
        } catch {
          failed.push(storageKey);
          continue;
        }
      }
      try {
        if (quarantine) storage.setItem(
          quarantinePrefix + encodeURIComponent(storageKey),
          raw,
        );
        storage.removeItem(storageKey);
      } catch { failed.push(storageKey); }
    }
    const retry = this._loadDeltas({ apply: false, preserveRecoveryKeys: reconstructed });
    // Do not let a successful retry erase uncertainty from a failed read or
    // enumeration. The raw records remain live until a fresh ordered load.
    for (const storageKey of failed) this._unreadableDeltaKeys.add(storageKey);
    if (failed.length || priorScanIncompleteWithoutKeys) this._deltaScanComplete = false;
    // A repaired delta remains live. Keep recovery scan-incomplete so save()
    // cannot compact it away before a fresh reload establishes its ordering.
    for (const storageKey of reloadRequired) this._unreadableDeltaKeys.add(storageKey);
    if (reloadRequired.length) this._deltaScanComplete = false;
    const scanReloadRequired = priorScanIncompleteWithoutKeys;
    if (retry.complete && failed.length === 0 && !scanReloadRequired &&
        this._unreadableDeltaKeys.size === 0) {
      this._deltaScanComplete = true;
    }
    let ok = failed.length === 0 && reloadRequired.length === 0 &&
      !scanReloadRequired &&
      this._deltaScanComplete && this._unreadableDeltaKeys.size === 0;
    if(ok&&reconstructed.size){
      const adopted={baseRaw:adoptionBaseRaw,rows:reconstructed};
      // The source may have changed after the explicit adoption. Keep
      // the raw evidence and require a fresh recovery rather than save it.
      if(!adoptionBaseRead||!this._sameAdoptedMemoRecoverySource(adopted)){
        for(const key of reconstructed.keys())reloadRequired.push(key);
        this._deltaScanComplete=false;ok=false;
      }else this._ordinaryMemoAdoptedRecovery=adopted;
    }
    if (ok) {
      if (!this._cleanupPending) this.lastSaveError = null;
      return true;
    }
    this.lastSaveError = {
      code: reloadRequired.length ? 'DELTA_RECOVERY_REPAIRED' : 'DELTA_RECOVERY_FAILED',
      message: reloadRequired.length || scanReloadRequired
        ? 'a fresh reload is required before recovery'
        : 'unreadable delta recovery remains pending',
      recoveryRequired: true,
      ...((reloadRequired.length || scanReloadRequired) ? { reloadRequired: true } : {}),
      pendingKeys: [...new Set([...failed, ...this._unreadableDeltaKeys])],
    };
    return false;
  }

  // NOTES-MIGRATION-SOURCE (tests/names-multitab-sync.test.mjs): an old
  // tab can replace comment 4 and add comment 8 between load and IDB seed.
  // Check the original bytes at the write boundary and again before cleanup.
  _sameMigrationSource(source) {
    if (!source) return true;
    const storage = this._storage();
    try {
      if (storage?.getItem(PREFIX + this.id) !== source.raw) return false;
      let count = 0;
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(this._deltaPrefix)) continue;
        if (source.deltas.get(key) !== storage.getItem(key)) return false;
        count++;
      }
      return count === source.deltas.size;
    } catch (error) {
      // REG-MIGRATION-READ (#10297, tests/names-multitab-sync.test.mjs):
      // a denied read must preserve the legacy copy and remain diagnosable.
      recordFallback('names:migration-source-read', error);
      return false;
    }
  }

  _clearDeltas(source = null) {
    const storage = this._storage();
    const remaining = new Map();
    const failedKeys = [];
    const keysToDelete = new Map(this._deltaBytes);
    if (!source && this._deltaPrefix && storage && typeof storage.length === 'number' && typeof storage.key === 'function') {
      try {
        const discovered = [];
        for (let i = 0; i < storage.length; i++) {
          const sk = storage.key(i);
          if (typeof sk === 'string' && sk.startsWith(this._deltaPrefix)) discovered.push(sk);
        }
        for (const sk of discovered) {
          if (!keysToDelete.has(sk)) keysToDelete.set(sk, 0);
        }
      } catch { recordFallback('names:catch_L1254'); /* fallback to tracked delta keys */ }
    }
    for (const [storageKey, bytes] of keysToDelete) {
      // Migration copies ordinary legacy memo rows; it never removes them.
      // An old client may still be writing this physical key.
      if (source && storageKey.startsWith(this._deltaPrefix + 'comments.')) {
        remaining.set(storageKey, bytes);
        continue;
      }
      try {
        if (source && storage.getItem(storageKey) !== source.deltas.get(storageKey)) {
          remaining.set(storageKey, bytes);
          failedKeys.push(storageKey);
          continue;
        }
        storage?.removeItem(storageKey);
      }
      catch {
        remaining.set(storageKey, bytes);
        failedKeys.push(storageKey);
      }
    }
    this._deltaBytes = remaining;
    this._deltaTotalBytes = [...remaining.values()].reduce((total, bytes) => total + bytes, 0);
    return {
      ok: this._deltaScanComplete && failedKeys.length === 0,
      failedKeys,
      scanIncomplete: !this._deltaScanComplete,
    };
  }

  _cleanupStatus(result) {
    if (result.ok) return null;
    return {
      code: result.scanIncomplete ? 'DELTA_SCAN_INCOMPLETE' : 'DELTA_CLEANUP_ERROR',
      message: result.scanIncomplete
        ? 'delta overlay scan was incomplete; cleanup remains pending'
        : 'base snapshot committed; stale delta cleanup remains pending',
      cleanupPending: true,
      durability: 'committed',
      pendingKeys: result.failedKeys,
    };
  }

  _persistDelta(kind, recordKey, value, meta = null) {
    if (!this.id || !this._deltaPrefix) return this._saveFailure('NO_ID');
    if (this.memoryOnly) return this._commitInMemory();
    const rev = meta?.rev ?? ++this._revCounter;
    const updatedAt = meta?.updatedAt ?? Date.now();
    if (this._useIdb) {
      if (this._legacyReadError) return this._saveFailure(this._legacyReadError, this._snapshotLoadError, { recoveryRequired:true });
      const generation = this._snapshotGeneration || nextNoteGeneration();
      this._snapshotGeneration = generation;
      this._snapshotState = SNAPSHOT_VALID;
      // REG-NOTES-EXPLICIT-TYPE (#10282, differentiation-integration):
      // a queued name delta cannot acknowledge an unsaved signature.
      const dirtyKey = `${kind}:${recordKey}`;
      this.lastMutationSaved = kind!=='comments' && !this._idbSnapshot.error;
      this.dirty = !this.lastMutationSaved || this._localDirty.size > Number(this._localDirty.has(dirtyKey));
      const commentBasis=meta?.commentBasis;
      const commentEpoch=this._commentClearEpoch;
      const pointEdit = this._localDirty.get(dirtyKey);
      const submittedEdit = commentBasis ? pointEdit : null;
      const recovering = !!(pointEdit?.pendingSeed || this._waitingForInitialMirror);
      if (recovering) {
        // #10290: storage may still be offline. Mark the row before putDelta
        // can throw so the eventual seed also includes the rejected write.
        if (pointEdit?.rev === rev) pointEdit.pendingSeed = true;
        this.lastMutationSaved = false;
        this.dirty = true;
      }
      // At an idle editor, reserve the real native write transaction now.
      // If another backend operation/wrapper prevents it, preserve the old
      // edit-time witness path instead of observing the fence later.
      const reserved=!recovering&&commentBasis&&!commentBasis.clearTicket&&!commentBasis.witness&&!this._idbPendingWrites
        ?this._idb?.tryReserveCommentDelta?.(this.id,String(recordKey),value,{generation,rev,updatedAt,
          commentBasis:{entryRevision:commentBasis.entryRevision,fenceRevision:commentBasis.fenceRevision}}):null;
      const reservedOutcome=reserved?reserved.then(result=>({result}),error=>({error})):null;
      if(commentBasis&&!reserved&&!commentBasis.entryRevision&&!commentBasis.clearTicket&&!commentBasis.witness&&this._authoritativeNotes)
        commentBasis.witness=this._idb?.captureCommentFence?.(this.id)||null;
      const receipt=this._queueIdbWrite(
        async () => {
          if(reservedOutcome){
            const outcome=await reservedOutcome;
            if(outcome.error)throw outcome.error;
            return outcome.result;
          }
          if(commentBasis && this._localDirty.get(dirtyKey)?.rev!==rev) return { commentSuperseded:true };
          if(commentBasis?.witness?.ready)await commentBasis.witness.ready;
          const ticket=commentBasis?.clearTicket;
          const witness=commentBasis?{entryRevision:commentBasis.entryRevision,
            fenceRevision:ticket?.revision||commentBasis.witness?.revision||commentBasis.fenceRevision}:undefined;
          if(ticket&&!ticket.revision)return {commentConflict:true};
          return this._idb.putDelta(this.id,kind,String(recordKey),value,
            {generation,rev,updatedAt,commentBasis:witness,recovering});
        },
        (result) => {
          // REG-COMMENT-CLEAR-EPOCH (#10285, tests/notes-idb.test.mjs):
          // an earlier write must never reinstall a cleared row's revision
          // or adopt the new draft and erase its pending clear ticket.
          if(result?.commentSuperseded || (commentBasis && commentEpoch!==this._commentClearEpoch))return;
          const cur = this._localDirty.get(dirtyKey);
          // REG-NOTES-PASSIVE-ROW (tests/notes-idb.test.mjs): queued saves
          // share the submitted edit object, even after a newer edit replaces it.
          if (pointEdit?.rev === rev && Number.isSafeInteger(result?.revision))
            pointEdit.committedRevision = result.revision;
          if(commentBasis&&Number.isSafeInteger(result?.revision)){
            const newer=(this._commentRevisions.get(String(recordKey))||0)>result.revision || this._commentFenceRevision>result.revision;
            if(!newer){
              this._commentFenceRevision=Math.max(this._commentFenceRevision,result.commentFenceRevision||0);
              this._commentRevisions.set(String(recordKey),result.revision);
              if(cur?.rev!==rev && cur?.commentBasis?.entryRevision===commentBasis.entryRevision) {
                cur.commentBasis.entryRevision=result.revision;
                cur.commentBasis.fenceRevision=result.commentFenceRevision;
                cur.commentBasis.clearTicket=null;
                cur.commentBasis.witness=null;
              }
            }
            if(cur?.rev===rev){
              if(newer) {
                const canonical=this._commentCanonical.get(String(recordKey));
                if(canonical==null)this.comments.delete(String(recordKey));else this.comments.set(String(recordKey),canonical);
              }
              this._commentCanonical.delete(String(recordKey));
            }else if(cur && !newer)this._commentCanonical.set(String(recordKey),value==null?null:String(value));
          }
          if (cur && cur.rev === rev) this._localDirty.delete(dirtyKey);
          meta?.commit?.();
          const idbRev = Number.isFinite(result?.revision) ? result.revision : this._idbRevision;
          this._broadcastSync({
            op: 'delta',
            kind,
            key: String(recordKey),
            value: value == null ? null : String(value),
            deleted: value == null,
            generation,
            rev,
            idbRev,
            ...(kind==='comments'?{commentFenceRevision:result?.commentFenceRevision}:{}),
            updatedAt,
          });
          this._writePing(rev, idbRev);
          // REG-COMMENT-COMMIT-CAPTURE (#10285, tests/hexdb-session-persistence.test.mjs):
          // slow writes may outlive both automatic backups of the old value.
          if(commentBasis && submittedEdit?.committedRevision===result?.revision && Number.isSafeInteger(result?.revision)
              && this._commentRevisions.get(String(recordKey))===result.revision)
            this._notifyChange('comment',{key:String(recordKey),value,committed:true});
        },
      );
      if(submittedEdit)this._commentReceipts.set(submittedEdit,receipt);
      if(commentBasis)void receipt.then(saved=>{if(!saved&&!this._disposed&&!submittedEdit?.pendingSeed)void this.hydrateFromIdb({migrate:false});});
      return true;
    }
    const storage = this._storage();
    if (!storage) return this._saveFailure('STORAGE_ERROR');
    if (this._snapshotState === SNAPSHOT_INVALID || this._snapshotState === SNAPSHOT_UNAVAILABLE) {
      return this._saveFailure(
        this._snapshotState === SNAPSHOT_UNAVAILABLE ? 'SNAPSHOT_READ_ERROR' : 'INVALID_SNAPSHOT',
        this._snapshotLoadError,
        { recoveryRequired: true },
      );
    }
    // A delta overlay needs a durable, replayable base. The first mutation of
    // a fresh store and the first mutation after a clear tombstone create a
    // real snapshot; a tombstone short-circuits delta loading on reopen.
    if (this._snapshotState !== SNAPSHOT_VALID || this._snapshotGeneration == null) return this.save();
    const storageKey = this._deltaKey(kind, recordKey);
    const text = JSON.stringify({
      kind,
      key: String(recordKey),
      deleted: value == null,
      generation: this._snapshotGeneration,
      ...(value == null ? {} : { value: String(value) }),
    });
    const bytes = new TextEncoder().encode(text).byteLength;
    const previousBytes = this._deltaBytes.get(storageKey) || 0;
    const projected = this._snapshotBytes + this._deltaTotalBytes - previousBytes + bytes;
    if (projected > this._maxBytes) return this.save();
    const dirtyKey = `${kind}:${recordKey}`;
    try {
      // REG-ORDINARY-CLEAR: a point under an unseen old generation is not
      // replayable. Preserve the draft and require a full checked save retry.
      const primary = JSON.parse(storage.getItem(PREFIX + this.id) || 'null');
      if (!primary || primary.cleared || primary.generation !== this._snapshotGeneration)
        return this._saveFailure('DELTA_SCAN_INCOMPLETE', null, {recoveryRequired:true});
      let ticket=null;
      if (kind==='comments'&&!this._skipOrdinaryMemoJournal) {
        const before=readOrdinaryMemoPoint(storage,this.id,String(recordKey));
        const scan=this._refreshOrdinaryMemoJournal(false);
        const visible=meta?.ordinaryMemoBefore??null;
        // Healthy active point receipts can be consolidated into one
        // verified full ordinary snapshot at the count/byte boundary.
        // Never use this to evict an unresolved draft or conflict.
        if(scan.error?.code==='ORDINARY_MEMO_JOURNAL_CAPACITY'&&
            scan.records.every(r=>r.phase==='confirmed'&&!r.conflict))return this.save();
        const unseen=before!==visible && (value==null?null:String(value))!==before && scan.records.some(r=>!r.superseded&&r.phase==='confirmed'&&
          r.writer!==this._tabId&&r.generation===this._snapshotGeneration&&
          (r.kind==='point'?r.key===String(recordKey)&&r.after===before:(r.after[String(recordKey)]??null)===before));
        ticket=this._beginOrdinaryMemoJournal(storage,'point',this._snapshotGeneration,
          value==null?null:String(value),before,String(recordKey),scan,{visibleBefore:visible,unseenPrior:unseen});
        if (ticket.error) return this._ordinaryMemoJournalFailure(ticket.error);
        if(unseen)return this._ordinaryMemoJournalFailure({code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'A different ordinary memo was confirmed before this edit was observed.'});
      }
      storage.setItem(storageKey, text);
      const currentPrimary = JSON.parse(storage.getItem(PREFIX + this.id) || 'null');
      if (!currentPrimary || currentPrimary.cleared || currentPrimary.generation !== this._snapshotGeneration) {
        if(ticket)this._refreshOrdinaryMemoJournal();
        return this._saveFailure('DELTA_SCAN_INCOMPLETE', null, {recoveryRequired:true});
      }
      if(ticket&&!this._confirmOrdinaryMemoJournal(storage,ticket))return false;
      this._deltaBytes.set(storageKey, bytes);
      this._deltaTotalBytes += bytes - previousBytes;
      const cur = this._localDirty.get(dirtyKey);
      if (cur && cur.rev === rev) this._localDirty.delete(dirtyKey);
      this.dirty = this._localDirty.size > 0;
      // REG-ORDINARY-RECEIPT: one acknowledged row must not dismiss a
      // different row's pending error/draft.
      if (!this._cleanupPending && !this.dirty) this.lastSaveError = null;
      this.lastMutationSaved = true;
      if (!this.lastSaveError && !this.dirty) this.onSaveSuccess?.();
      this._broadcastSync({
        op: 'delta',
        kind,
        key: String(recordKey),
        value: value == null ? null : String(value),
        deleted: value == null,
        generation: this._snapshotGeneration,
        rev,
        updatedAt,
      });
      return true;
    } catch (error) { return this._saveFailure(error?.name || 'STORAGE_ERROR', error); }
  }

  _commitInMemory(event) {
    this._localDirty.clear();
    this.dirty = false;
    this.lastMutationSaved = true;
    this.lastSaveError = null;
    this.onSaveSuccess?.();
    // Individual setters already publish their own change events.
    if (event) this._notifyChange(event);
    return true;
  }

  _saveFailure(code, error = null, detail = {}) {
    this.dirty = true;
    this.lastMutationSaved = false;
    this.lastSaveError = {
      code: code || 'STORAGE_ERROR',
      message: error?.message || String(error || ''),
      ...detail,
    };
    this.onSaveError?.(this.lastSaveError);
    return false;
  }

  // #10217: persist a detached import under the same writer as ordinary
  // edits. A subsequent edit must never be cleared by this completion.
  _queueImport(request) {
    const rev = this._revCounter;
    const current = () => !this._disposed && rev === this._revCounter && request.isCurrent();
    const generation = nextNoteGeneration();
    const { names, comments, vars, types, structs } = request.delta;
    const snapshot = { v:2, generation, names, comments, vars, types, structs:structs || [] };
    this._noteReplacePending++;
    const receipt=this._queueIdbWrite(async () => {
      if (!current()) return;
      const result = await this._idb.replaceStore(this.id, snapshot,
        { replace:true, guard:current, expectedRevision:this._idbRevision });
      if (!current()) {
        // The change may race the transaction's completion event. Restore
        // the live edits only if no other writer has advanced the revision.
        return this._idb.replaceStore(this.id, this._snapshotObject(),
          { replace:true, guard:() => true, expectedRevision:result.revision });
      }
      this._snapshotGeneration = generation;
      this._snapshotState = SNAPSHOT_VALID;
      this._localDirty.clear();
      this._commentCanonical.clear();
      this._commentRevisions=new Map((result.commentKeys||[]).map(key=>[key,result.revision]));
      this._commentFenceRevision=result.commentFenceRevision??result.revision;
      this._commentViewRevision=result.revision;
      this._updateIdbRevision(result.revision);
      this._idbSnapshot = { revision: result.revision, structs: copyStructs(snapshot.structs) };
      this._deferredSnapshot = 0;
      request.committed = request.publish(true);
      const next = ++this._revCounter;
      this._broadcastSync({ op:'save', replace:true, generation, rev:next, idbRev:result.revision });
      this._writePing(next, result.revision);
      this._notifyChange('save');
      return result;
    });
    void receipt.then(saved=>{
      this._noteReplacePending--;
      if(!saved)this._mirrorRefreshRequired=true;
    });
    return true;
  }

  save({ replace = false, pendingImport = null } = {}) {
    if (!this.id) return this._saveFailure('NO_ID');
    if (this.memoryOnly) return this._commitInMemory('save');
    if (this._useIdb) {
      // #10297 (NOTES-IDB-INCOMPLETE-MIGRATION, tests/names-multitab-sync.test.mjs):
      // an import at revision zero would mask unread comment 4096 on reload.
      if (this._legacyReadError) return this._saveFailure(this._legacyReadError, this._snapshotLoadError, { recoveryRequired:true });
      if (replace && pendingImport) return this._queueImport(pendingImport);
      // #10290 (notes-idb.test.mjs): Retry save after renaming 42 must
      // not create a partial primary that hides memo 7. A peer may already
      // own the same row, so never bulk-write a held edit past its fence.
      if (!replace && (this.hasPendingPointWrites || this._waitingForInitialMirror)) {
        // #10290 (notes-idb.test.mjs): a later in-place structure edit
        // invalidates an outstanding seed just like a point edit does.
        this._deferredSnapshot = ++this._revCounter;
        this.dirty = true;
        this.lastMutationSaved = false;
        return false;
      }
      const generation = nextNoteGeneration();
      const rev = ++this._revCounter;
      const snapshot = this._snapshotObject(generation);
      // TypeStore edits nested members in place. Freeze this request's data,
      // but let earlier commits on this same snapshot update its diff base.
      const basis = this._idbSnapshot;
      const commentEpoch=this._commentClearEpoch;
      const commentViewRevision=this._commentViewRevision;
      const commentRevisions=new Map(this._commentRevisions);
      try {
        snapshot.structs = copyStructs(snapshot.structs);
      } catch (error) {
        return this._saveFailure('INVALID_SNAPSHOT', error);
      }
      const dirtySnapshot = new Map(this._localDirty);
      // Preserve this omission even if a later complete hydration retires
      // the live suppression set before this captured save executes.
      if (!replace) for (const name of this._durableOwnSeedNames) {
        if (!dirtySnapshot.has('names:' + name)) delete snapshot.names[name];
      }
      // REG-HISTORY-SNAPSHOT (tests/a3-type-var-edit-undo.test.mjs):
      // a full save queued behind fixed → delete must include delete only
      // if that write committed. Preserve edits made after this save request.
      const history = [...this._pendingVarHistory];
      this._snapshotGeneration = generation;
      this._snapshotState = SNAPSHOT_VALID;
      this.dirty = Boolean(this._idbSnapshot.error) || [...dirtySnapshot.values()].some(edit=>edit.kind==='comments');
      this.lastMutationSaved = !this.dirty;
      if(replace)this._noteReplacePending++;
      const receipt=this._queueIdbWrite(
        async () => {
          for (const pending of history) {
            if (!pending.committed || dirtySnapshot.get(pending.dirtyKey)?.rev > pending.rev) continue;
            if (pending.value) snapshot.vars[pending.key] = pending.value;
            else delete snapshot.vars[pending.key];
            dirtySnapshot.delete(pending.dirtyKey);
          }
          for(const [key, edit] of dirtySnapshot) {
            // REG-NOTES-PASSIVE-ROW: only unacknowledged edits may override a newer peer.
            if ((edit.kind === 'comments' || !replace)
                && Number.isSafeInteger(edit.committedRevision)) dirtySnapshot.delete(key);
            // REG-NOTES-OWN-SEED-QUEUED (tests/notes-idb.test.mjs): this exact
            // name edit committed in an earlier queued save. Do not replay
            // its stale captured value as a dirty or passive row.
            if (!replace && edit.kind === 'names' && Number.isSafeInteger(edit.ownSeedCommittedRevision)) {
              dirtySnapshot.delete(key);
              delete snapshot.names[edit.key];
            }
          }
          // REG-NOTES-OWN-SEED-QUEUED: these names are already durable;
          // a later disjoint save must not replay stale passive values.
          if (!replace) for (const name of this._durableOwnSeedNames) {
            if (!dirtySnapshot.has('names:' + name)) delete snapshot.names[name];
          }
          for(const edit of dirtySnapshot.values()) if(edit.commentBasis) {
            const basis=edit.commentBasis;
            if(basis.witness?.ready)await basis.witness.ready;
            if(basis.clearTicket&&!basis.clearTicket.revision)return {commentConflict:true};
            basis.fenceRevision=basis.clearTicket?.revision||basis.witness?.revision||basis.fenceRevision;
            basis.clearTicket=null;basis.witness=null;
          }
          return this._idb.replaceStore(
            this.id,
            {
              ...snapshot, baseRevision: this._idbRevision, localDirty: dirtySnapshot,
              snapshotRevision: basis.revision, baseStructs: basis.structs, commentViewRevision, commentRevisions,
            },
            { replace },
          );
        },
        (result) => {
          // REG-COMMENT-CLEAR-EPOCH: a queued full save can predate clear too.
          if (commentEpoch !== this._commentClearEpoch) return;
          if (replace && Number.isFinite(result?.revision)) {
            basis.revision = result.revision;
            this._commentRevisions.clear();
            this._commentViewRevision=result.revision;
          }
          for(const key of result?.commentKeys||[]) {
            if((this._commentRevisions.get(key)||0)<=result.revision && this._commentFenceRevision<=result.revision)
              this._commentRevisions.set(key,result.revision);
          }
          if(Number.isSafeInteger(result?.commentFenceRevision))
            this._commentFenceRevision=Math.max(this._commentFenceRevision,result.commentFenceRevision);
          basis.structs = snapshot.structs;
          if (this._deferredSnapshot <= rev) this._deferredSnapshot = 0;
          let commentsCommitted=false;
          for (const [k, meta] of dirtySnapshot) {
            const cur = this._localDirty.get(k);
            if (Number.isSafeInteger(result?.revision)) meta.committedRevision = result.revision;
            if (meta.kind === 'names' && meta.ownSeedWitness && Number.isSafeInteger(result?.revision)) {
              meta.ownSeedCommittedRevision = result.revision;
              this._durableOwnSeedNames.add(meta.key);
            }
            if(meta.kind==='comments'&&Number.isSafeInteger(result?.revision)){
              commentsCommitted=true;
              const newer=(this._commentRevisions.get(meta.key)||0)>result.revision||this._commentFenceRevision>result.revision;
              if(cur?.rev===meta.rev){
                if(newer){
                  const value=this._commentCanonical.get(meta.key);
                  if(value==null)this.comments.delete(meta.key);else this.comments.set(meta.key,value);
                }
                this._commentCanonical.delete(meta.key);
              }else if(cur&&!newer&&cur.commentBasis?.entryRevision===meta.commentBasis?.entryRevision){
                // A later draft may follow only this editor's own committed
                // predecessor, not a more recent peer write.
                cur.commentBasis.entryRevision=result.revision;
                cur.commentBasis.fenceRevision=result.commentFenceRevision;
                cur.commentBasis.clearTicket=null;
                cur.commentBasis.witness=null;
                this._commentCanonical.set(meta.key,meta.value??null);
              }
            }
            if (cur && cur.rev === meta.rev) this._localDirty.delete(k);
          }
          const idbRev = Number.isFinite(result?.revision) ? result.revision : this._idbRevision;
          this._broadcastSync({ op: 'save', replace, generation, rev, idbRev });
          this._writePing(rev, idbRev);
          // REG-COMMENT-COMMIT-CAPTURE: one backup refresh for the entire batch.
          if(commentsCommitted)this._notifyChange('comment',{committed:true});
        },
        basis,
      );
      void receipt.then(saved=>{
        if(replace){
          this._noteReplacePending--;
          if(!saved)this._mirrorRefreshRequired=true;
        }
        if(!saved&&!this._disposed)void this.hydrateFromIdb({migrate:false});
      });
      this._notifyChange('save');
      return true;
    }
    const storage = this._storage();
    if (!storage) return this._saveFailure('STORAGE_ERROR');
    if (this._snapshotState === SNAPSHOT_INVALID || this._snapshotState === SNAPSHOT_UNAVAILABLE) {
      return this._saveFailure(
        this._snapshotState === SNAPSHOT_UNAVAILABLE ? 'SNAPSHOT_READ_ERROR' : 'INVALID_SNAPSHOT',
        this._snapshotLoadError,
        { recoveryRequired: true },
      );
    }
    // A full rewrite can compact the overlay only when every delta was read.
    // An unreadable key may still contain the newest edit, so preserve it for
    // explicit recovery instead of declaring the in-memory subset durable.
    if (!this._deltaScanComplete && this._snapshotState !== SNAPSHOT_TOMBSTONE) {
      return this._saveFailure('DELTA_SCAN_INCOMPLETE', null, { recoveryRequired: true });
    }
    if((this._ordinaryMemoAdoptedRecovery&&!this._sameAdoptedMemoRecoverySource(this._ordinaryMemoAdoptedRecovery))||
        (this._ordinaryLegacyImportWitness&&!this._sameOrdinaryLegacyImportSource(this._ordinaryLegacyImportWitness)))
      return this._saveFailure('DELTA_SCAN_INCOMPLETE',null,{recoveryRequired:true});
    if (!replace && !this._mergeStorageBeforeSave(storage)) {
      return this._saveFailure('DELTA_SCAN_INCOMPLETE', null, {recoveryRequired:true});
    }
    const generation = nextNoteGeneration();
    const o = this._snapshotObject(generation);
    let text;
    try { text = JSON.stringify(o); } catch (error) { return this._saveFailure('SERIALIZE_ERROR', error); }
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > this._maxBytes) return this._saveFailure('TOO_LARGE', null, { bytes, maxBytes: this._maxBytes });
    const memoBefore = !this._skipOrdinaryMemoJournal ? this._readLegacyMemoRecoverySnapshot({allowMissing:true,adoptedRecovery:this._ordinaryMemoAdoptedRecovery}) : null;
    let memoTicket=null;
    if (!this._skipOrdinaryMemoJournal && (this.comments.size || (memoBefore&&Object.keys(memoBefore.comments).length) ||
        [...this._localDirty.values()].some(edit=>edit.kind==='comments') || this._ordinaryMemoRecoveryError)) {
      if (!memoBefore)return this._ordinaryMemoJournalFailure({code:'ORDINARY_MEMO_JOURNAL_READ',message:'Could not read the ordinary memo source.'});
      if (!replace) {
        const keys=new Set([...Object.keys(memoBefore.comments),...this.comments.keys()]);
        for(const k of keys)if(!this._localDirty.has('comments:'+k) &&
          (memoBefore.comments[k]??null)!==(this.comments.get(k)??null))
          return this._saveFailure('DELTA_SCAN_INCOMPLETE',null,{recoveryRequired:true});
      }
      const scan=this._refreshOrdinaryMemoJournal(false);
      const unseenRows=!replace?[...this._localDirty.values()].filter(edit=>edit.kind==='comments' &&
        Object.hasOwn(edit,'ordinaryMemoBefore') && edit.ordinaryMemoBefore!==(memoBefore.comments[edit.key]??null) &&
        edit.value!==(memoBefore.comments[edit.key]??null) && scan.records.some(r=>!r.superseded&&r.phase==='confirmed'&&r.writer!==this._tabId&&
          (r.kind==='point'?r.key===edit.key&&r.after===(memoBefore.comments[edit.key]??null)
            : (r.after[edit.key]??null)===(memoBefore.comments[edit.key]??null))))
        .map(edit=>edit.key):[];
      memoTicket=this._beginOrdinaryMemoJournal(storage,'snapshot',generation,o.comments,memoBefore.comments,null,scan,{unseenRows});
      if(memoTicket.error)return this._ordinaryMemoJournalFailure(memoTicket.error);
      if(unseenRows.length)return this._ordinaryMemoJournalFailure({code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'A different ordinary memo was confirmed before a draft was observed.'});
      if(!this._sameLegacyMemoRecoverySource(memoBefore.observed)||
          (this._ordinaryMemoAdoptedRecovery&&!this._sameAdoptedMemoRecoverySource(this._ordinaryMemoAdoptedRecovery))||
          (this._ordinaryLegacyImportWitness&&!this._sameOrdinaryLegacyImportSource(this._ordinaryLegacyImportWitness)))
        return this._ordinaryMemoJournalFailure({code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'Ordinary memo source changed before compaction.'});
    }
    try {
      storage.setItem(PREFIX + this.id, text);
      if(memoTicket&&storage.getItem(PREFIX+this.id)!==text)return this._ordinaryMemoJournalFailure({code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'Ordinary memo compaction was superseded before confirmation.'});
      if(memoTicket&&!this._confirmOrdinaryMemoJournal(storage,memoTicket))return false;
      this._snapshotBytes = bytes;
      this._snapshotState = SNAPSHOT_VALID;
      this._snapshotGeneration = generation;
      this._snapshotLoadError = null;
      this._ordinaryMemoAdoptedRecovery=null;
      this._ordinaryLegacyImportWitness=null;
      const cleanup = this._clearDeltas();
      this._cleanupPending = !cleanup.ok;
      this.dirty = false;
      this._localDirty.clear();
      this.lastSaveError = this._cleanupStatus(cleanup);
      this.lastMutationSaved = true;
      // REG-JOURNAL-POST-CLEANUP (#10298): a denied final read cannot
      // confirm the journal any more than a conflicting receipt can.
      const verification = memoTicket && this._refreshOrdinaryMemoJournal().error;
      // A pending peer ticket may still be in its own preflight.
      if (verification?.code === 'ORDINARY_MEMO_JOURNAL_CONFLICT' ||
          verification?.code === 'ORDINARY_MEMO_JOURNAL_READ') {
        this.lastSaveError = verification;
        this.lastMutationSaved = false;
      }
      if (!this.lastSaveError) this.onSaveSuccess?.();
      this._broadcastSync({ op: 'save', replace, generation });
      this._notifyChange('save');
      return this.lastMutationSaved;
    } catch (error) {
      return this._saveFailure(error?.name || 'STORAGE_ERROR', error);
    }
  }

  replaceAll({ names, comments, vars, types, structs } = {}, { replaceVars = true, save = true } = {}) {
    this.names.clear();
    this.comments.clear();
    this.types.clear();
    if (replaceVars) this.vars.clear();
    this._localDirty.clear();
    this._commentCanonical.clear();
    for (const [k, v] of iterEntries(names)) {
      if (v != null && v !== '') this.names.set(String(k), String(v));
    }
    for (const [k, v] of iterEntries(comments)) {
      if (v != null && v !== '') this.comments.set(String(k), String(v));
    }
    for (const [k, v] of iterEntries(types)) {
      if (v != null && v !== '') this.types.set(String(k), String(v));
    }
    if (replaceVars) {
      for (const [k, v] of iterEntries(vars)) {
        // REG-VAR-ALIAS (tests/decompiler/decompile-engine-field.test.mjs):
        // a bulk replacement must reject "delete" just like a new edit.
        if (isPseudocodeVarName(v)) this.vars.set(String(k), v);
      }
    }
    this.structs = Array.isArray(structs) ? structs.slice() : [];
    this.dirty = true;
    if (!save) return true;
    return this.save({ replace: true });
  }

  /* ── トランザクション ─────────────────────────────────── */

  transaction(fn) {
    this._transactionDepth = (this._transactionDepth || 0) + 1;
    let succeeded = false;
    try {
      const result = fn();
      succeeded = true;
      return result;
    } finally {
      this._transactionDepth--;
      // REG-ORDINARY-TRANSACTION-THROW: a failed callback may leave only a
      // partial memo edit. Keep its draft for explicit retry, as in the
      // async transaction, instead of confirming it on the failure path.
      if (succeeded && this._transactionDepth === 0 && this.dirty) {
        this.save();
      }
    }
  }

  async transactionAsync(fn) {
    this._transactionDepth = (this._transactionDepth || 0) + 1;
    let succeeded = false;
    try {
      const result = await fn();
      succeeded = true;
      return result;
    } finally {
      this._transactionDepth--;
      if (succeeded && this._transactionDepth === 0 && this.dirty) {
        this.save();
      }
    }
  }

  /* ── 名前 ─────────────────────────────────────────────── */

  nameOf(addr) { return this.names.get(key(addr)) || null; }

  setName(addr, name, { save = true } = {}) {
    const k = key(addr);
    if (!k) return this._saveFailure('INVALID_KEY');
    const clean = cleanName(name);
    if (clean) this.names.set(k, clean);
    else this.names.delete(k);
    const meta = this._markLocalDirty('names', k, clean || null);
    this.dirty = true;
    if (this._transactionDepth > 0 || !save) {
      this._notifyChange('name', { key: k, value: clean || null });
      return true;
    }
    const ok = this._persistDelta('names', k, clean || null, meta);
    this._notifyChange('name', { key: k, value: clean || null });
    return ok;
  }

  /** 保存済みの名前をぜんぶ [{addr, name}] で返す（起動時に索引へ流し込む）。 */
  nameEntries() {
    const out = [];
    for (const [k, v] of this.names) {
      try { out.push({ addr: BigInt(k), name: v }); } catch { recordFallback('names:catch_L1535'); /* skip */ }
    }
    return out;
  }

  /* ── メモ ─────────────────────────────────────────────── */

  comment(addr) { return this.comments.get(key(addr)) || null; }

  // For an explicit retry of a conflicted draft, undo must start from the
  // actual prior confirmed text, not the locally preserved uncommitted text.
  hasUnconfirmedComment(addr) {
    const k=key(addr);
    if(this._localDirty.has('comments:'+k))return true;
    if(!this._useIdb&&this._ordinaryMemoRecoveryError){
      const scan=this._refreshOrdinaryMemoJournal(false);
      return scan.error?.code==='ORDINARY_MEMO_JOURNAL_READ'||this._ordinaryMemoJournalRelevantConflict(scan,'point',k);
    }
    return false;
  }

  confirmedComment(addr) {
    const k=key(addr);
    return this._commentCanonical.has(k)?this._commentCanonical.get(k):this.comment(addr);
  }

  setComment(addr, text, { save = true } = {}) {
    const k = key(addr);
    if (!k) return this._saveFailure('INVALID_KEY');
    const clean = cleanComment(text);
    const ordinaryMemoBefore = !this._useIdb
      ? (this._localDirty.has('comments:'+k)&&Object.hasOwn(this._localDirty.get('comments:'+k),'ordinaryMemoBefore')
        ? this._localDirty.get('comments:'+k).ordinaryMemoBefore : this.comments.get(k)??null) : null;
    if(this._useIdb&&!this._localDirty.has('comments:'+k))this._commentCanonical.set(k,this.comments.get(k)??null);
    if(this._useIdb)this.lastMutationSaved=false;
    if (clean) this.comments.set(k, clean);
    else this.comments.delete(k);
    const deferFence=save&&!this._transactionDepth&&!this._idbPendingWrites&&typeof this._idb?.tryReserveCommentDelta==='function';
    const meta = {...this._markLocalDirty('comments', k, clean || null,{deferFence}),
      ...(!this._useIdb?{ordinaryMemoBefore}:{})};
    if(!this._useIdb)this._localDirty.get('comments:'+k).ordinaryMemoBefore=ordinaryMemoBefore;
    this.dirty = true;
    if (this._transactionDepth > 0 || !save) {
      this._notifyChange('comment', { key: k, value: clean || null });
      return true;
    }
    const ok = this._persistDelta('comments', k, clean || null, meta);
    this._notifyChange('comment', { key: k, value: clean || null });
    return ok;
  }

  // A discard decision applies only to the drafts the user saw.
  get commentDraftRevision() {
    for (const edit of this._localDirty.values()) {
      if (edit.kind === 'comments') return this._revCounter;
    }
    return null;
  }

  commentCount() { return this.comments.size; }

  /* ── 変数と型 ─────────────────────────────────────────── */

  varName(func, k) { return this.vars.get(key(func) + ':' + k) || null; }

  setVarName(func, k, name, { save = true, fromHistory = false } = {}) {
    const kk = key(func) + ':' + k;
    if (!key(func)) return this._saveFailure('INVALID_KEY');
    // REG-VAR-HISTORY (tests/a3-type-var-edit-undo.test.mjs): undoing
    // "delete" → "fixed" restores the saved spelling verbatim, including
    // aliases predating the editor's validation rules.
    const clean = fromHistory ? name : cleanName(name);
    // REG-VAR-ALIAS (tests/decompiler/decompile-engine-field.test.mjs):
    // reject a new "delete" edit without touching the previous spelling.
    if (!fromHistory && clean && !isPseudocodeVarName(clean)) return this._saveFailure('INVALID_VAR_NAME');
    // REG-SAME-VAR (tests/a3-type-var-edit-undo.test.mjs): defer direct
    // writes to 4096:a1 until its pending history receipt settles. A write
    // to 4096:a2 can still proceed independently.
    for (const pending of this._pendingVarHistory) {
      if (pending.key === kk) return pending.receipt.then(() =>
        this._disposed ? false : this.setVarName(func, k, name, {save, fromHistory}));
    }
    const prior = this.vars.get(kk);
    const dirtyKey = 'vars:' + kk;
    const previousDelta = this._localDirty.get(dirtyKey);
    const wasDirty = this.dirty;
    // REG-HISTORY-SNAPSHOT (tests/a3-type-var-edit-undo.test.mjs): until
    // delete commits, expose fixed and let any earlier write clear its own
    // dirty revision. Rejection must never resurrect a committed delta.
    if (fromHistory && save && !this._transactionDepth && this._useIdb) {
      const pending = {key:kk, dirtyKey, value:clean, rev:++this._revCounter, committed:false};
      const commit = () => {
        pending.committed = true;
        if (this._localDirty.get(dirtyKey)?.rev > pending.rev) return;
        this._localDirty.delete(dirtyKey);
        if (clean) this.vars.set(kk, clean);
        else this.vars.delete(kk);
        this._notifyChange('var', {key:kk, value:clean || null});
      };
      if (!this._persistDelta('vars', kk, clean || null, {rev:pending.rev, commit})) return false;
      this._pendingVarHistory.add(pending);
      this.lastMutationSaved = false;
      this.dirty = true;
      pending.receipt = this._idbQueue.then(saved => {
        this._pendingVarHistory.delete(pending);
        if (!saved) this.dirty = Boolean(this._idbSnapshot.error) || this._localDirty.size > 0 || (wasDirty && !previousDelta);
        return saved && pending.committed;
      });
      return pending.receipt;
    }
    if (clean) this.vars.set(kk, clean);
    else this.vars.delete(kk);
    const meta = this._markLocalDirty('vars', kk, clean || null);
    this.dirty = true;
    if (this._transactionDepth > 0 || !save) {
      this._notifyChange('var', { key: kk, value: clean || null });
      return true;
    }
    const ok = this._persistDelta('vars', kk, clean || null, meta);
    // REG-VAR-HISTORY (tests/a3-type-var-edit-undo.test.mjs): a
    // synchronous failure restores fixed and its pending delta for retry.
    if (!ok && fromHistory) {
      if (prior === undefined) this.vars.delete(kk);
      else this.vars.set(kk, prior);
      if (previousDelta) this._localDirty.set(dirtyKey, previousDelta);
      else this._localDirty.delete(dirtyKey);
      this.dirty = wasDirty;
      return false;
    }
    this._notifyChange('var', { key: kk, value: clean || null });
    return ok;
  }

  typeOf(func, k) { return this.types.get(key(func) + ':' + k) || null; }

  // REG-NOTES-EXPLICIT-TYPE (#10282, tests/notes-idb.test.mjs):
  // workbench signatures use raw keys, unlike a function's field type.
  // Track only committed edits, never rows copied from an old snapshot.
  markTypeEdited(recordKey) {
    const meta = this._markLocalDirty('types', recordKey, this.types.get(recordKey) ?? null);
    this.dirty = true;
    return meta;
  }

  /**
   * REG-TYPE-PRIMARY-SAVE (tests/notes-idb.test.mjs): the workbench writes
   * "0x100000440" → "int add(int left, int right)" straight into the map and
   * only marks it. Once #10285 required a primary receipt, that edit always
   * read "has not been saved" and was gone after a reload. Write every marked
   * row that has no write under way; a failed row can be tried again.
   */
  saveTypeEdits() {
    if (this._transactionDepth > 0) return true;
    let ok = true;
    for (const edit of [...this._localDirty.values()]) {
      if (edit.kind !== 'types' || this._typeWrites.has(edit)) continue;
      if (!this._persistDelta('types', edit.key, edit.value, edit)) { ok = false; continue; }
      if (!this._useIdb) continue;
      this._typeWrites.add(edit);
      void this._idbQueue.then((saved) => { if (saved === false) this._typeWrites.delete(edit); });
    }
    return ok;
  }

  setType(func, k, type, { save = true } = {}) {
    const kk = key(func) + ':' + k;
    if (!key(func)) return this._saveFailure('INVALID_KEY');
    const clean = (type || '').toString().slice(0, MAX_TYPE_LENGTH).trim();
    if (clean) this.types.set(kk, clean);
    else this.types.delete(kk);
    const meta = this.markTypeEdited(kk);
    if (this._transactionDepth > 0 || !save) {
      this._notifyChange('type', { key: kk, value: clean || null });
      return true;
    }
    const ok = this._persistDelta('types', kk, clean || null, meta);
    this._notifyChange('type', { key: kk, value: clean || null });
    return ok;
  }

  /* ── まとめて ─────────────────────────────────────────── */

  get count() { return this.names.size + this.comments.size + this.vars.size + this.types.size; }

  clear({durable = false} = {}) {
    // An explicitly requested clear still supersedes an unreadable old
    // overlay. Journal the locally observed memo map with an incomplete
    // before witness rather than blocking that deliberate clear.
    const memoBeforeClear=!this._useIdb&&!this.memoryOnly?Object.fromEntries(this.comments):null;
    const memoDirtyBeforeClear=memoBeforeClear?new Map([...this._localDirty].filter(([k])=>k.startsWith('comments:'))):null;
    const restoreMemoDraft=()=>{
      if(!memoBeforeClear)return;
      this.comments.clear();for(const [k,v] of Object.entries(memoBeforeClear))this.comments.set(k,v);
      for(const [k,edit] of memoDirtyBeforeClear)this._localDirty.set(k,edit);
    };
    this.names.clear(); this.comments.clear(); this.vars.clear(); this.types.clear();
    // REG-NOTES-STRUCT-SYNC: TypeStore.add retains this array across clear.
    this.structs.length = 0;
    this._localDirty.clear();
    this._commentClearEpoch++;
    this._ownSeedReceipt = null;
    this._commentRevisions.clear();
    this._commentCanonical.clear();
    this.dirty = true;
    if (!this.id) {
      this._notifyChange('clear');
      return this._saveFailure('NO_ID');
    }
    if (this.memoryOnly) return this._commitInMemory('clear');
    if (this._useIdb) {
      const generation = nextNoteGeneration();
      const rev = ++this._revCounter;
      const updatedAt = Date.now();
      this._snapshotState = SNAPSHOT_TOMBSTONE;
      this._snapshotGeneration = generation;
      this._snapshotLoadError = null;
      this.dirty = false;
      this.lastMutationSaved = true;
      this.migratedFrom = null;
      const basis = { revision: 0, structs: [] };
      const ticket={revision:0};
      this._commentClearTicket=ticket;
      this._idbSnapshot = basis;
      const receipt = this._queueIdbWrite(
        async () => {
          try {
            return await this._idb.clearStore(this.id,{generation,rev,updatedAt});
          } catch(error) {
            // REG-MEMO-CLEAR-RECOVERY: the primary still owns its old data
            // on failure. Recover while this exact writer/ticket owns the
            // queue, before resuming subsequent edits. Newer drafts stay
            // dirty and never silently adopt a failed clear's witness.
            if(!this._disposed&&this._commentClearTicket===ticket){
              ticket.recovering=true;
              try { await this.hydrateFromIdb({migrate:false,recoverClear:ticket}); }
              finally { ticket.recovering=false; }
            }
            throw error;
          }
        },
        (result) => {
          const idbRev = Number.isFinite(result?.revision) ? result.revision : this._idbRevision;
          basis.revision = idbRev;
          ticket.revision=idbRev;
          this._commentFenceRevision=idbRev;
          this._commentViewRevision=idbRev;
          if(this._commentClearTicket===ticket) {
            this._commentClearTicket=null;
            // Atomic clear returns a complete empty primary, not a point
            // receipt. Retire the failed-read fence only for this clear,
            // and discard reads that began before its commit.
            if(Number.isSafeInteger(result?.revision) && idbRev>0 && idbRev===this._idbRevision) {
              this._fullNoteReadFailed=false;
              this._mirrorRefreshRequired=false;
              this._mirrorSeedFailed=false;
              this._pendingProjectMirror=null;
              this._deferredSnapshot=0;
              this._mirrorSaveError=null;
              this._hydrateSeq++;
            }
          }
          this._broadcastSync({ op: 'clear', generation, rev, idbRev });
          this._writePing(rev, idbRev);
        },
      );
      this._notifyChange('clear');
      return durable ? receipt : true;
    }
    const storage = this._storage();
    if (!storage) {
      restoreMemoDraft();
      this._notifyChange('clear');
      return this._saveFailure('STORAGE_ERROR');
    }
    // Keep the legacy payload intact for old app versions, but atomically write
    // a primary-key tombstone so this version never migrates it again.
    let tombstoneWritten=false;
    try {
      const generation = nextNoteGeneration();
      const tombstone = JSON.stringify({ v: 2, cleared: true, generation });
      let memoTicket=null;
      if(!this._skipOrdinaryMemoJournal){
        const memoBefore=this._readLegacyMemoRecoverySnapshot({allowMissing:true});
        const scan=this._refreshOrdinaryMemoJournal(false);
        if((memoBefore&&Object.keys(memoBefore.comments).length)||scan.records.length||scan.error){
          memoTicket=this._beginOrdinaryMemoJournal(storage,'clear',generation,{},memoBefore?.comments??memoBeforeClear,null,scan,
            {beforeIncomplete:!memoBefore});
          if(memoTicket.error){restoreMemoDraft();return this._ordinaryMemoJournalFailure(memoTicket.error);}
          if(memoBefore&&!this._sameLegacyMemoRecoverySource(memoBefore.observed)){restoreMemoDraft();return this._ordinaryMemoJournalFailure({code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'Ordinary memo source changed before clear.'});}
        }
      }
      storage.setItem(PREFIX + this.id, tombstone);
      tombstoneWritten=true;
      if(memoTicket&&storage.getItem(PREFIX+this.id)!==tombstone)return this._ordinaryMemoJournalFailure({code:'ORDINARY_MEMO_JOURNAL_CONFLICT',message:'Ordinary memo clear was superseded before confirmation.'});
      if(memoTicket&&!this._confirmOrdinaryMemoJournal(storage,memoTicket))return false;
      this._snapshotBytes = new TextEncoder().encode(tombstone).byteLength;
      this._snapshotState = SNAPSHOT_TOMBSTONE;
      this._snapshotGeneration = generation;
      this._snapshotLoadError = null;
      this._ordinaryMemoAdoptedRecovery=null;
      this._ordinaryLegacyImportWitness=null;
      this._deltaScanComplete = true;
      this._unreadableDeltaKeys.clear();
      const cleanup = this._clearDeltas();
      this._cleanupPending = !cleanup.ok;
      this.dirty = false;
      this.lastSaveError = this._cleanupStatus(cleanup);
      this.lastMutationSaved = true;
      this.migratedFrom = null;
      if (!this.lastSaveError) this.onSaveSuccess?.();
      this._broadcastSync({ op: 'clear', generation });
      this._notifyChange('clear');
      return true;
    } catch (error) {
      if(!tombstoneWritten)restoreMemoDraft();
      this._notifyChange('clear');
      return this._saveFailure(error?.name || 'STORAGE_ERROR', error);
    }
  }

  /** 書き出し（バックアップ・共有用）。 */
  toJSON() {
    return JSON.stringify({
      v: 1, id: this.id,
      names: Object.fromEntries(this.names),
      comments: Object.fromEntries(this.comments),
      vars: Object.fromEntries(this.vars),
      types: Object.fromEntries(this.types),
      structs: this.structs,
    }, null, 1);
  }

  /** 読み込み（書き出したものを戻す）。既存の内容とまぜる。 */
  fromJSON(text) {
    const o = JSON.parse(text);
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('invalid-notes-import');
    // Identity comparison stays type-preserving: a structured id must never
    // launder into this store's namespace through String() coercion (#5968).
    if (o.id != null && typeof o.id !== 'string') throw new Error('notes-file-mismatch');
    if (o.id != null && this.id != null && o.id !== this.id) throw new Error('notes-file-mismatch');
    const plainSection = (value) => {
      if (value == null) return null;
      if (typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid-notes-import');
      return value;
    };
    const names = plainSection(o.names);
    const comments = plainSection(o.comments);
    const vars = plainSection(o.vars);
    const types = plainSection(o.types);
    if (o.structs != null && !Array.isArray(o.structs)) throw new Error('invalid-notes-import');
    let n = 0;
    if (names) {
      for (const [k, v] of Object.entries(names)) {
        if (typeof v !== 'string') continue;
        const nk = key(k);
        if (!nk) continue;
        const clean = cleanName(v);
        if (!clean) continue;
        this.names.set(nk, clean);
        this._markLocalDirty('names', nk, clean);
        n++;
      }
    }
    if (comments) {
      // REG-ORDINARY-IMPORT: the synchronous ordinary memo batch cannot
      // change whether it awaits initial recovery; avoid rescanning preceding
      // dirty rows for each newly imported memo.
      const pendingSeed = !!this._waitingForInitialMirror;
      for (const [k, v] of Object.entries(comments)) {
        if (typeof v !== 'string') continue;
        const nk = key(k);
        if (!nk) continue;
        const clean = cleanComment(v);
        if (!clean) continue;
        if(this._useIdb&&!this._localDirty.has('comments:'+nk))this._commentCanonical.set(nk,this.comments.get(nk)??null);
        const ordinaryMemoBefore=!this._useIdb?(this._localDirty.has('comments:'+nk)&&Object.hasOwn(this._localDirty.get('comments:'+nk),'ordinaryMemoBefore')
          ? this._localDirty.get('comments:'+nk).ordinaryMemoBefore : this.comments.get(nk)??null):null;
        this.comments.set(nk, clean);
        this._markLocalDirty('comments', nk, clean, {pendingSeed});
        if(!this._useIdb)this._localDirty.get('comments:'+nk).ordinaryMemoBefore=ordinaryMemoBefore;
        n++;
      }
    }
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        if (typeof v !== 'string') continue;
        const clean = cleanName(v);
        // REG-VAR-ALIAS (tests/decompiler/decompile-engine-field.test.mjs):
        // importing "delete" must leave the prior valid alias unchanged.
        if (!isPseudocodeVarName(clean)) continue;
        this.vars.set(k, clean);
        this._markLocalDirty('vars', k, clean);
        n++;
      }
    }
    if (types) {
      for (const [k, v] of Object.entries(types)) {
        if (typeof v !== 'string') continue;
        const clean = v.slice(0, MAX_TYPE_LENGTH).trim();
        if (!clean) continue;
        this.types.set(k, clean);
        this._markLocalDirty('types', k, clean);
        n++;
      }
    }
    if (Array.isArray(o.structs)) this.structs = this.structs.concat(o.structs);
    this.dirty = true;
    this.lastMutationSaved = this.save();
    return n;
  }
}

/**
 * 名前として使える形に整える。
 * 記号だらけの名前は、あとで検索やスクリプトから引けなくなるので落とす。
 */
export function cleanName(name) {
  if (name == null) return '';
  let s = String(name).replace(/[\r\n\t]/g, ' ').trim();
  if (!s) return '';
  if (s.length > MAX_NAME_LENGTH) s = s.slice(0, MAX_NAME_LENGTH);
  return s;
}

// Storage and editor history must agree, including trimming after the cap.
export function cleanComment(text) {
  return (text || '').toString().slice(0, MAX_COMMENT_LENGTH).trim();
}

/** 何も保存しない置き場（ファイル未選択のとき）。 */
export const EMPTY_NOTES = new NoteStore(null);
