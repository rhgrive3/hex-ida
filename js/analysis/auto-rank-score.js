// @ts-check
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { isGraphicsGoal, isRuntimeGoal } from '../purpose-scope.js';
import { wantsOwnCode } from '../vendors.js';

// Transfer columns for auto_rank_score.cpp. All 64-bit VAs remain BigInts.
// Arrays returned by this module own their storage, including across nested
// lookups in SymbolIndex and ProgramIndex.
export const stage = Object.freeze({ evidence:0, classify:1, seeds:2, expand:3, scan:4, body:5, final:6, ties:7, late:9, bounded:10 });
export const late = Object.freeze({ sharedTimer:0, ownTimer:1, partialNumeric:2, virtualUpdate:3, increaseShape:4 });
// Options of a typed request, beside the bits of goalFlags().
export const ASKED = 512, KEEP_TIES = 1024, RESTORES = 2048, SEMANTIC_ORDER = 4096;
export const GRAPHICS_GOAL = 8192, RUNTIME_GOAL = 16384, OWN_CODE_GOAL = 32768;
export function goalFlags(goal, program, game) {
  return +!!goal.expects?.numeric | +!!goal.expects?.store << 1 | +!!goal.expects?.compare << 2 |
    +!!goal.expects?.crypto << 3 | +game << 4 | +(goal.id === 'ads') << 5 |
    +(goal.id === 'purchase') << 6 | +!!program << 7 |
    (+isGraphicsGoal(goal?.text, goal?.id) << 13) | (+isRuntimeGoal(goal?.text, goal?.id) << 14) |
    (+wantsOwnCode(goal?.id, goal?.text) << 15);
}

function address(value) {
  const n = BigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) throw Object.assign(new RangeError('WASM アドレスの範囲外です'), { code:'AUTO_WASM_REQUIRED' });
  return n;
}

// REG-AUTO-RANK-LINKS. Group repeated opaque dictionary IDs in encounter
// order. Later pages supply only a head per key to earlier pages. Each
// link is a one-based row number and zero ends a chain.
export function rankLinks(tokens, keys) {
  const next=new Uint32Array(tokens), heads=new Uint32Array(keys);
  for (let end=next.length;end>0;) {
    const first=Math.max(0,end-262144), n=end-first;
    const page=keys>1048576 ? new Map() : null;
    if (page) for (let i=first;i<end;++i) {
      const key=next[i];
      if (key>=keys) { next[i]=0xffffffff; continue; }
      if (!page.has(key)) page.set(key,page.size);
      next[i]=page.get(key);
    }
    const count=page ? page.size : keys;
    const bytes=4*(3+n+count);
    requireAutoBatch('auto_rank_links','hex_auto_rank_class_refs',bytes,(run,buffer,ptr)=>{
      const data=new Uint32Array(buffer,ptr,bytes/4);
      data.set([first,next.length,count]);
      data.set(next.subarray(first,end),3);
      if (page) {
        for (const [key,id] of page) data[3+n+id]=heads[key];
      } else data.set(heads,3+n);
      if (run(ptr,bytes,n|0x08000000)!==n) return null;
      next.set(data.subarray(3,3+n),first);
      if (page) for (const [key,id] of page) heads[key]=data[3+n+id];
      else heads.set(data.subarray(3+n));
      return true;
    });
    end=first;
  }
  return {next,heads};
}

function aliasLinks(rows, spelling) {
  const ids=new Map(), tokens=new Uint32Array(rows.length);
  for (let i=0;i<rows.length;++i) {
    const key=spelling ? rows[i].name : rows[i].candidate;
    let token=ids.get(key);
    if (token===undefined) { token=ids.size; ids.set(key,token); }
    tokens[i]=token;
  }
  return rankLinks(tokens,ids.size);
}

// At most two runs occupy scratch at once. Keep an identity together
// until the native alias winner has been chosen, including aliases whose
// combined UTF-16 bodies do not fit a single transfer.
const RUN_BYTES = 1900000;
export function pick(rows, mode, flags) {
  let bytes = 16;
  for (const row of rows) bytes += 76 + (mode ? row.name.length*2 : 0);
  if (bytes<=RUN_BYTES*2) return pickBlock(rows,mode,flags);
  const cost = row => 76+(mode ? row.name.length*2 : 0);
  function chunk(list, start) {
    let end=start, used=0;
    while (end<list.length && used+cost(list[end])<=RUN_BYTES) used+=cost(list[end++]);
    if (end===start) throw Object.assign(new RangeError('WASM 名称長の上限を超えています'),{code:'AUTO_WASM_REQUIRED'});
    return list.slice(start,end);
  }
  function merge(a,b) {
    const out = [];
    let l=0,r=0;
    while (l<a.length && r<b.length) {
      const left=chunk(a,l), right=chunk(b,r);
      const result=pickBlock(left.concat(right),mode,flags,true,left.length);
      out.push(...result.all);
      l+=result.left;
      r+=result.right;
    }
    return out.concat(a.slice(l),b.slice(r));
  }
  let runs=[], pending=[], used=0;
  function flush() {
    if (pending.length) runs.push(pickBlock(pending,mode,flags,true).all);
    pending=[];used=0;
  }
  function route(list, spelling=false) {
    const {heads,next}=aliasLinks(list,spelling);
    for (const head of heads) {
      if (!next[head-1] && cost(list[head-1])<=RUN_BYTES) {
        const row=list[head-1], size=cost(row);
        if (used+size>RUN_BYTES) flush();
        pending.push(row);
        used+=size;
        continue;
      }
      let total=0;
      const group=[];
      for (let id=head;id;id=next[id-1]) {
        const row=list[id-1];
        group.push(row);
        total+=cost(row);
      }
      if (used+total>RUN_BYTES) flush();
      if (total<=RUN_BYTES) {
        pending.push(...group);
        used+=total;
      } else if (!mode && !spelling) {
        // Many different labels may share one address. Split only on
        // exact spelling, preserving the first occurrence of each label.
        route(group,true);
      } else {
        let winners=[];
        for (let j=0;j<group.length;) {
          const part=chunk(group,j);
          winners=pickBlock(winners.concat(part),mode,flags,true).all;
          j+=part.length;
        }
        if (winners.length) runs.push(winners);
      }
    }
  }
  route(rows);
  flush();
  while (runs.length>1) {
    const next=[];
    for (let i=0;i<runs.length;i+=2) next.push(i+1<runs.length?merge(runs[i],runs[i+1]):runs[i]);
    runs=next;
  }
  const all=runs[0] || [];
  const n=all.length;
  if (!n) return {all:[],selected:[],capped:false};
  const size=16+n*8;
  const result=requireAutoBatch('auto_rank_sample','hex_auto_rank_sample',size,(run,buffer,ptr) => {
    const data=new Uint32Array(buffer,ptr,size/4);
    for (let i=0;i<n;++i) data[4+i]=all[i].owner || 0;
    if (run(ptr,size,n,mode,flags) || data[1]>n) return null;
    return {ids:data.slice(4+n,4+n+data[1]),capped:!!data[2]};
  });
  return {all:mode?[]:all,selected:Array.from(result.ids,i=>all[i]),capped:result.capped};
}

function pickBlock(rows, mode, flags, runOnly = false, split = 0) {
  const n = rows.length;
  if (!n) return { all:[], selected:[], capped:false };
  const names = new Map();
  let chars = 0;
  if (mode) for (const {name} of rows) {
    if (!names.has(name)) { names.set(name, chars); chars += name.length; }
  }
  const bytes = 16 + n * 76 + 2 * chars;
  return requireAutoBatch('auto_rank_pick', 'hex_auto_rank_pick', bytes, (run, buffer, ptr) => {
    const data = new DataView(buffer, ptr, bytes);
    data.setUint32(12, split, true);
    const spelling = identitySlots();
    const units = new Uint16Array(buffer, ptr + 16 + 76 * n, chars);
    for (const [text, offset] of names) for (let i = 0; i < text.length; ++i) units[offset + i] = text.charCodeAt(i);
    for (let i = 0; i < n; ++i) {
      const a = rows[i], pos = 16 + i * 64;
      data.setBigUint64(pos, a.addr, true);
      data.setBigUint64(pos + 8, a.candidate, true);
      data.setFloat64(pos + 16, mode ? a.match.score : a.match.effectiveScore, true);
      data.setFloat64(pos + 24, a.match.diagFactor, true);
      data.setUint32(pos + 32, a.owner || 0, true);
      data.setUint32(pos + 36, a.match.flags, true);
      data.setUint32(pos + 40, a.vendor || 0, true);
      data.setUint32(pos + 44, a.match.length, true);
      data.setUint32(pos + 48, mode ? names.get(a.name) : spelling(a.name), true);
      data.setUint32(pos + 52, a.name.length, true);
      data.setUint32(pos + 56, 0, true);
      data.setUint32(pos + 60, a.primary || 0, true);
    }
    if (run(ptr, bytes, n, mode, flags | 0x80000000) || data.getUint32(12,true)!==0x414c4953) return null;
    const count = data.getUint32(0, true), kept = data.getUint32(4, true);
    if (count > n || kept > count) return null;
    const order = new Uint32Array(buffer, ptr + 16 + 64 * n, n * 2);
    if (runOnly) {
      const right = data.getUint32(8,true);
      if (split && (!count || kept+right!==count)) return null;
      const all = new Array(count);
      for (let i=0;i<count;++i) {
        const j=order[i];
        if (j>=n) return null;
        rows[j].weight=data.getFloat64(16+j*64+(mode===1?24:16),true);
        all[i]=rows[j];
      }
      return {all,left:kept,right,selected:[],capped:false};
    }
    const selected = new Array(kept), all = [];
    for (let i = 0; !mode && i < count; ++i) all.push(rows[order[i]]);
    for (let i = 0; i < kept; ++i) {
      const j = order[n + i];
      if (j >= n) return null;
      selected[i] = rows[j];
      selected[i].weight = data.getFloat64(16 + j * 64 + (mode === 1 ? 24 : 16), true);
    }
    return { all, selected, capped:!!data.getUint32(8, true) };
  });
}

export function identitySlots() {
  const ids = new Map();
  return key => {
    if (!ids.has(key)) ids.set(key, ids.size);
    return ids.get(key);
  };
}

export function makePick(addr, candidate, name, match, slot, owner = 0, vendor = 0, primary = 0) {
  return { addr:address(addr), candidate:address(candidate), name, match, slot, owner, vendor, primary };
}

export function scoreMachine(flags, limit) {
  const rows = [], byAddr = new Map();
  let state = new Uint8Array();
  function candidate(addr, site) {
    const key = address(addr);
    let c = byAddr.get(key);
    if (!c) {
      const value = { addr, name:null, score:0, reasons:[], strings:[], stats:null, firstSite:site ?? addr };
      c = { id:rows.length, addr:key, value, reasons:[] };
      rows.push(c);
      byAddr.set(key, c);
    }
    return c;
  }
  function execute(command, events = [], options = flags) {
    const n = rows.length;
    if (state.length < n * 64) {
      const next = new Uint8Array(64 * n);
      next.set(state);
      const addresses = new BigUint64Array(next.buffer);
      for (let i = state.length / 64; i < n; ++i) addresses[i * 8] = rows[i].addr;
      state = next;
    }
    const capacity = Math.min(85000, Math.floor((8 * 1024 * 1024 - 8 - n * 72) / 96));
    const emitted = [];
    if (capacity <= 0) throw Object.assign(new RangeError('候補の件数が WASM の上限を超えました'), { code:'AUTO_WASM_REQUIRED' });
    for (let first = 0;; first += capacity) {
      const count = Math.min(capacity, events.length - first);
      const bytes = 8 + n * 72 + 96 * count;
      const result = requireAutoBatch('auto_rank_score', 'hex_auto_rank_score', bytes, (run, buffer, ptr) => {
        const header = new Uint32Array(buffer, ptr, 2);
        header.fill(0);
        const states = new Uint8Array(buffer, ptr + 8, n * 64);
        states.set(state);
        const wire = new Float64Array(buffer, ptr + 8 + n * 64, count * 12);
        wire.fill(0);
        for (let i = 0; i < count; ++i) wire.set(events[first + i].input, i * 12);
        const used = run(ptr, bytes, n, count, command | 256, options, limit) - 1;
        const final = command === stage.final;
        if (used < 0 || used > (final ? header[0] : count) || header[0] > n || header[1] > n) return null;
        state.set(states);
        if (command === stage.ties) {
          for (let i=0;i<count;++i) events[first+i].out=wire.slice(i*12+5,i*12+8);
        } else if (!final && used) {
          const snapshot=wire.slice(0,used*12);
          for (let i=0;i<used;++i) {
            const index=snapshot[i*12];
            if (!Number.isInteger(index) || index<0 || index>=count) return null;
            const event=events[first+index];
            event.out=snapshot.subarray(i*12+5,(i+1)*12);
            emitted.push(event);
          }
        }
        const order = new Uint32Array(buffer, ptr + 8 + n * 64 + count * 96, 2 * n);
        return {ids:order.slice(0,final ? used : header[0]),slots:order.slice(n,n+header[1]),total:header[0],emitted};
      });
      if (first + count === events.length) return result;
    }
  }
  function read(row) {
    const data = new DataView(state.buffer, row.id * 64, 64);
    return {score:data.getFloat64(8, true), confidence:data.getFloat64(16, true),
      flags:data.getUint32(24, true), stars:data.getUint32(32, true), group:data.getUint32(36, true),
      orderOnly:data.getUint16(56, true)};
  }
  return {rows, byAddr, candidate, execute, read};
}

export function sortReasons(rows) {
  const all = rows.flatMap(c => c.reasons);
  if (!all.length) return;
  const bytes = 8 * (all.length + rows.length);
  const order = requireAutoBatch('auto_rank_reasons', 'hex_auto_rank_reasons', bytes, (run, buffer, ptr) => {
    const data = new Int32Array(buffer, ptr, bytes / 4);
    for (let i = 0; i < rows.length; ++i) data[i] = rows[i].reasons.length;
    for (let i = 0; i < all.length; ++i) data[rows.length + i] = all[i].points;
    if (run(ptr, bytes, rows.length, all.length)) return null;
    return data.slice(rows.length + all.length, rows.length + all.length * 2);
  });
  let k = 0;
  for (const row of rows) for (let i = 0; i < row.reasons.length; ++i) row.reasons[i] = all[order[k++]];
}
