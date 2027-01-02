// @ts-check
import { requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { lookupForAutoGoal } from '../goals.js';
import { rankDictionary } from '../rank.js';
import { evidence } from '../evidence.js';
import { WorkBudget } from '../platform/work-budget.js';
import { presetScopeLexicon } from '../purpose-scope.js';
import { encodeVendor } from './auto-rank-run.js';
import { automaticLookups } from './auto-rank-lookup.js';
import { goalFlags } from './auto-rank-score.js';
import { scanLexicon } from './auto-rank-text.js';

const reasonCodes = ['', 'string-ref', 'name-match', 'callee-name', 'caller-name', 'calls-match',
  'called-by-match', 'numeric', 'popular', 'size-penalty', 'vendor', 'crypto-const', 'state-key', 'field-label', 'value-form'];
const outputs = ['', 'fn-string-ref', 'fn-name-match', 'fn-callee-match', 'fn-caller-match',
  'fn-numeric', 'fn-called-often', 'fn-too-large', 'third-party-class', 'library-prefix-class', 'fn-crypto-const', 'fn-state-key', 'fn-field-label', 'fn-value-form'];
const structure = ['fn-writes-field', 'fn-field-rmw-clamped', 'fn-field-rmw', 'fn-store-observed',
  'fn-formula-verified', 'fn-name-exact', 'fn-selector', 'fn-string-ref', 'fn-string-exclusive',
  'fn-string-relay', 'fn-caller-write-target', 'fn-name-match', 'fn-owner-class',
  'fn-touches-field', 'fn-crypto-const', 'fn-shape-site'];
const kinds = ['', 'direct', 'indirect-resolved', 'tail'];
const W = 16;
const mode = { reasons:0, seeds:1, frontier:2, edges:4, expanded:5,
  verify:6, relay:7, anchors:8, shapes:9, location:11, ranked:12, thin:13, local:14,
  merge:15, mergeLabels:16, owners:17, visits:18, prior:19, focus:20 };

// Scratch is never live across a ProgramIndex query, owner lookup or evidence
// factory call. The indirection vector carries native selections and ordering.
function batch(command, rows, inputs = [], extra = []) {
  const n = rows.length, bytes = 8 * ((n + 1) * W + extra.length + n);
  const data = new Float64Array(bytes / 8 - n);
  data.set(inputs);
  rows.forEach((r,i) => data.set(r,(i+1)*W));
  data.set(extra,(n+1)*W);
  const count = requireAutoBatch('auto_function', 'hex_auto_function', bytes, (run, buffer, ptr) => {
    const view = new Float64Array(buffer, ptr, data.length);
    view.set(data);
    const used = run(ptr,bytes,command,n,extra.length);
    if (used < 0 || used > n) return null;
    data.set(view);
    return used;
  });
  const selected = Array.from({length:count}, (_,j) => {
    const i = data[(j+2)*W-1]-1;
    return {i,r:data.subarray((i+1)*W,(i+2)*W)};
  });
  return {header:data.subarray(0,W), selected};
}
function token(ids,key) {
  let id=ids.get(key);
  if (id===undefined) ids.set(key,id=ids.size);
  return id;
}
function idBatch(command,ids,key) {
  const merge=command===mode.mergeLabels, n=ids.length, size=n*(merge?8:4);
  const domain=merge ? 'auto_function_merge' : 'auto_function_callers';
  return requireAutoBatch(domain,'hex_auto_function',size,(run,buffer,ptr)=>{
    const view=new Uint32Array(buffer,ptr,n);
    view.set(ids);
    const used=merge ? run(ptr,size,command,key,n) : run(ptr,size,command,n,key);
    if (command===mode.prior || command===mode.focus) return used===0 || used===1 ? used : null;
    return used<0 || used>(merge?n-key:n) ? null : view.slice(0,used);
  });
}
function scalar(v) { return typeof v === 'number' ? v : NaN; }
// REG-FN-MERGE. Pack entire label lists together, never split a
// function's first-text set. Snapshot all user data before the lease.
function labels(groups, flags, total, describe) {
  const result = [];
  let rows=[], bytes=65540;
  function flush() {
    if (!rows.length) return;
    bytes = Math.ceil(bytes/4)*4;
    requireAutoBatch('auto_function_labels','hex_auto_function_labels',bytes,(run,buffer,ptr)=>{
      const view = new DataView(buffer,ptr,bytes);
      const words = new Uint16Array(buffer,ptr,bytes/2);
      let at=rows.length*20;
      for (let i=0;i<rows.length;++i) {
        const r=rows[i], p=i*40;
        view.setFloat64(p,r.users,true);
        view.setFloat64(p+8,r.score,true);
        view.setUint32(p+24,r.body.length,true);
        view.setUint32(p+28,r.id,true);
        view.setUint32(p+32,r.type,true);
        view.setUint32(p+36,r.start,true);
        for (let j=0;j<r.body.length;++j) words[at++]=r.body.charCodeAt(j);
      }
      const used=run(ptr,bytes,rows.length|0x80000000,flags,0,total,0);
      if (used<0 || used>rows.length) return null;
      let seen=0;
      for (let j=0;j<rows.length;++j) {
        const order=view.getUint32(j*40+36,true);
        if (!order) continue;
        if (order>4) return null;
        const {group,i}=rows[j];
        result[group].hits[order-1]={i,lr:view.getFloat64(j*40+16,true)};
        ++seen;
      }
      return seen===used ? true : null;
    });
    rows=[];
    bytes=65540;
  }
  for (let group=0;group<groups.length;++group) {
    const entry=describe(groups[group],group);
    result.push(entry);
    const {strings,vendor,role}=entry;
    if (!strings?.length) continue;
    const ids=new Map();
    let size=0;
    const block=Array.from(strings,(s,i)=>{
      const text=s?.text;
      const type=text==null ? 0 : typeof text==='string' ? 1 : 2;
      const body=type===1 ? text : '';
      size+=41+body.length*2;
      return {body,type,id:token(ids,text),users:s?.users==null ? 0 : scalar(s.users),score:scalar(s?.score),
        group,i,start:i ? 0 : 1 | +!!role<<1 | vendor<<2};
    });
    if (bytes+size>8388608 || rows.length+block.length>100000) flush();
    const base=rows.length;
    for (const r of block) { r.id+=base; rows.push(r); }
    bytes+=size;
  }
  flush();
  return result;
}

function address(v) {
  try { return v == null ? null : BigInt(v); } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}
function columns(addr) {
  const n = BigInt(addr);
  if (n<0n || n>0xffffffffffffffffn) autoWasmRequired('auto_function','address');
  return [Number(n>>32n),Number(n&0xffffffffn)];
}
function bits(candidate) {
  let mask = 0;
  for (const row of candidate.evidence) {
    const id = structure.indexOf(row.code);
    if (id >= 0) mask |= 1<<id;
  }
  return mask;
}
function shapeSeeds(o, list) {
  const sites = [], ids = new Map();
  for (const sh of list) for (const site of sh?.sites || []) {
    const addr = address(typeof site === 'object' ? site?.addr : site);
    if (addr == null) continue;
    const start = o.program?.functionRange?.(addr)?.start ?? o.program?.functionStartOf?.(addr)
      ?? o.symbols?.functionStartAt?.(addr) ?? addr;
    const fn = address(start);
    if (fn == null) continue;
    sites.push({sh,addr:fn,id:token(ids,fn)});
  }
  const out = new Map();
  for (const {i,r} of batch(mode.shapes,sites.map(s => [s.id,s.sh.score ?? 0.7])).selected) {
    const {addr} = sites[i];
    out.set(addr.toString(), {addr,offset:sites[r[4]].sh.offset ?? null,score:r[2],sites:r[3]});
  }
  return out;
}
function verify(candidates, seen, confirmed, count) {
  const rows = candidates.map(c => [+seen.has(c.key), +!!c.verified,
    c.fusion?.rawLogOdds ?? c.fusion?.logOdds ?? -Infinity]);
  return batch(mode.verify,rows,[candidates[0]?.fusion?.logOdds ?? -Infinity,count,+confirmed])
    .selected.map(({i}) => candidates[i]);
}
function relay(candidates, goal) {
  const rows = candidates.map(c => [bits(c),+!!c.stats,+(c.stats?.covered !== false),
    +!!c.hasWriteStats,c.stats?.store ?? NaN,c.stats?.atomic || 0,c.stats?.total,
    c.strings?.length || 0,c.instructions,c.hop ?? 0]);
  let dirty = false;
  for (const {i,r} of batch(mode.relay,rows,[+!!goal.expects?.store]).selected) {
    const c = candidates[i];
    if (r[10]) c.isStringRelay = true;
    if (r[11]) {
      c.evidence.push(evidence('fn-string-relay',1,{reason:'string-only-no-store',hop:c.hop ?? 0},0.08));
      dirty = true;
    }
    if (r[12]) {
      c.evidence.push(evidence('fn-caller-write-target',1,{
        hop:c.hop,edgeKind:c.edgeKind || 'direct',verified:!!r[13],
      },r[12]));
      dirty = true;
    }
  }
  return dirty;
}
// REG-FN-MERGE (tests/wasm-auto-rank.test.mjs). Read both arrays at
// the actual merge point. Another address can share the target array and
// the next input can alias it. Publish the original objects after reset.
function appendLabels(target, incoming) {
  if (!Array.isArray(incoming) || !incoming.length) return;
  const ids = new Map(), n = target.length + incoming.length;
  if (n > 1000000) autoWasmRequired('auto_function_merge','labels');
  const texts = new Uint32Array(n);
  let at = 0;
  for (const list of [target,incoming]) for (const item of list) {
    if (at>=target.length && !item) { texts[at++]=0xffffffff; continue; }
    texts[at++] = token(ids,item?.text);
  }
  const order=idBatch(mode.mergeLabels,texts,target.length);
  for (const i of order) target.push(incoming[i]);
}

function attachOwners(pending) {
  if (!pending.length) return;
  const ids = new Map(), extra = [];
  const rows = pending.map(({candidate,seed}) => {
    const at = extra.length;
    for (const [i,e] of candidate.evidence.entries()) {
      if (e.code==='fn-owner-class') extra.push(token(ids,e.detail?.className),+(e.detail?.via==='cxx-rtti'),i);
    }
    return [(extra.length-at)/3,token(ids,seed.className)];
  });
  for (const {i,r} of batch(mode.owners,rows,[],extra).selected) {
    const {candidate,seed,strength} = pending[i];
    const item = evidence('fn-owner-class',strength,{
      className:seed.className,slotIndex:seed.slotIndex,via:seed.via,
    });
    if (r[2]<0) candidate.evidence.push(item);
    else candidate.evidence[r[2]]=item;
  }
}

// REG-FN-READ-ORDER (tests/wasm-auto-rank.test.mjs). A later getter may
// erase an earlier label or edit its string-ref. Only read ahead through
// plain inputs. On a boundary build that row in order, still using WASM.
// PR #10193 (wasm-auto-rank.test.mjs). Reading owner.sel or spreading
// any string-ref detail property can change the next key from 2n to 1n.
function plainInputs(c,owner) {
  function data(o,keys=null) {
    if (!o) return true;
    const proto=Object.getPrototypeOf(o);
    return (proto===Object.prototype || proto===null) &&
      (keys ?? Reflect.ownKeys(o)).every(k=>!Object.getOwnPropertyDescriptor(o,k)?.get);
  }
  function list(rows,keys,reasons=false) {
    if (!rows) return true;
    if (!Array.isArray(rows) || Object.getPrototypeOf(rows)!==Array.prototype || Object.hasOwn(rows,Symbol.iterator)) return false;
    for (let i=0;i<rows.length;++i) {
      const d=Object.getOwnPropertyDescriptor(rows,i);
      if (!d || d.get || !data(d.value,keys)) return false;
      if (reasons && !data(d.value?.detail)) return false;
    }
    return true;
  }
  return data(owner,['sel','className']) &&
    data(c,['addr','name','strings','reasons','vendor','stats']) && data(c.vendor,['kind','confidence']) &&
    list(c.strings,['text','users','score','addr','site']) && list(c.reasons,['code','points','detail'],true);
}

function mergeFunctions(api,o,goal,shapes,rtti,stringsByFunc,candidates,byKey) {
  const ids = new Map(), rows = [];
  function add(key,kind,score) {
    rows.push([token(ids,key),kind,scalar(score)]);
  }
  const ranked = [], indices=[], sources=[], pending=[];
  function publish(i,candidate) {
    sources[i]=candidate;
    candidates.push(candidate);
    byKey.set(candidate.key,candidate);
  }
  let done=0;
  function mergeRanked({selected,header},built=null) {
    // After the first duplicate an earlier append can change a later
    // input by reference. Read those labels only when building the row.
    const projected=built ? [] : api.project(ranked.slice(done,header[0]));
    for (let i=done;i<ranked.length;++i) {
      const first=selected[i].r[3];
      const candidate=built ?? api.build(ranked[i],indices[i],projected[i-done]);
      if (first===i) publish(i,candidate);
      else appendLabels(sources[first].strings,ranked[i].strings);
    }
    done=ranked.length;
  }
  for (const [i,c] of api.inputs.entries()) {
    // REG-FN-READ-ORDER. An address getter can clear earlier labels, or a
    // strings getter can change the next address from 2n to 1n. Publish
    // preceding rows before an accessor and merge its actual key now.
    if (!c) continue;
    const dynamic=!api.canBatch(c,i);
    if (dynamic && done<ranked.length) mergeRanked(batch(mode.merge,rows));
    const addr=c.addr;
    if (addr==null) continue;
    const built=dynamic ? api.build(c,i) : null;
    add(built ? built.key : addr.toString(),0,null);
    ranked.push(c);
    indices.push(i);
    if (built) mergeRanked(batch(mode.merge,rows),built);
  }
  const seeds = Array.from(shapes.values());
  for (const s of seeds) add(s.addr.toString(),1,s.score);
  const start = ranked.length + seeds.length;
  for (const s of rtti) add(s.addr.toString(),2,s.rankScore);
  const merged=batch(mode.merge,rows);
  mergeRanked(merged);
  for (const {i,r} of merged.selected.slice(ranked.length)) {
    const first = r[3], seed = i<start ? seeds[i-ranked.length] : rtti[i-start];
    if (i===first) {
      const addr=seed.addr, name=typeof o.symbols?.nameAt==='function' ? o.symbols.nameAt(addr)||null : null;
      const strings = i>=start && stringsByFunc ? (stringsByFunc.get(addr)||[]).map(text=>({text})) : [];
      publish(i,api.build({addr,name,reasons:[],strings}));
    }
    const candidate=sources[first];
    if (i>=start) {
      if (r[5]) { attachOwners(pending); pending.length=0; }
      pending.push({candidate,seed,strength:r[4]});
    }
    else candidate.evidence.push(evidence('fn-shape-site',r[4],{
      offset:seed.offset,goal:goal.id,sites:seed.sites,
    }));
  }
  attachOwners(pending);
}
export function autoFunctions(o, goal, ranked) {
  // A bound goal brings its own dictionary, with the typed words of a request.
  const lookup = lookupForAutoGoal(goal) || automaticLookups(rankDictionary()).forGoal(goal);
  const dict = lookup.dictionary, column = lookup.column-1;
  const flags = goalFlags(goal,o.program,presetScopeLexicon.values.has(goal.id));
  const rawTotal = Number(o.functionCount || o.symbols?.functionCount || 2000);
  const names = new Map([[null,{flags:1,length:0}]]);
  function preload(values) {
    const texts = [...new Set(values)].filter(t => t && !names.has(t));
    for (const hit of scanLexicon(dict,texts,17,column)) names.set(texts[hit.index],hit);
  }
  const inputs = batch(mode.ranked,ranked.map(c => [+(c?.addr != null)])).selected.map(({i}) => ranked[i]);
  preload(inputs.map(c => c.name));
  const owners=o.fields ? o.autoEvidence.location.ownersFor(o.fields,inputs) : [];
  const universe = batch(mode.reasons,[],[rawTotal]).header[0];
  function project(list) {
    let rows=[];
    const reasons=list.map(()=>[]), sources=[];
    function flush() {
      for (const {r} of batch(mode.reasons,rows,[rawTotal,0,1]).selected) {
        const detail=sources[r[4]][r[6]].detail;
        const value=r[2]===1 && detail?.text ? {...detail,sourceKey:'string:'+detail.text} : detail;
        reasons[r[4]].push(evidence(outputs[r[2]],r[3],value));
      }
      rows=[];
    }
    const packed=labels(list,flags,universe,(c,group)=>{
      const name=c.name || null;
      if (!names.has(name)) preload([name]);
      const details=names.get(name), source=c.reasons || [];
      if (rows.length+source.length>60000) flush();
      // PR #10193. Snapshot the original 17 points before a vendor
      // getter can reset them to zero. Numeric strength must stay 0.68.
      const first=rows.length;
      const count=source.length;
      for (let i=0;i<count;++i) {
        const reason=source[i];
        const code=reasonCodes.indexOf(reason.code)<0 ? 0 : reasonCodes.indexOf(reason.code);
        rows.push([code,reason.points,0,0,group,0,i]);
      }
      if (c.vendor?.confidence && c.vendor.confidence!=='high') {
        for (let i=first;i<rows.length;++i) rows[i][5]=1;
      }
      sources.push(source);
      // A strings getter can also edit its own reasons. Finish those first.
      if (list.length===1 && rows.length) flush();
      return {name,details,strings:c.strings || [],vendor:encodeVendor(c.vendor,flags),
        role:details.flags,hits:[],reasons:reasons[group]};
    });
    if (rows.length) flush();
    return packed;
  }
  function build(c,index,projected=undefined) {
    const owner = !o.fields ? null : index==null ? o.autoEvidence.location.ownerOf(o.fields,c.addr) : owners[index];
    const {name,details,strings,hits,reasons:ev}=projected ?? project([c])[0];
    for (const {i,lr} of hits) {
      const {text,term,addr,site,users}=strings[i];
      ev.push(evidence('fn-string-exclusive',1,{text,term,addr,site,users,of:universe,sourceKey:'string:'+text},lr));
    }
    if (owner) {
      const m = lookup.name(owner.sel || '');
      if (m) ev.push(evidence('fn-selector',m.score,{sel:owner.sel,className:owner.className}));
      const cm = lookup.text(owner.className);
      if (cm) ev.push(evidence('fn-owner-class',cm.score,{className:owner.className}));
    }
    if (details.length) ev.push(evidence('fn-name-exact',1,{name}));
    return {key:c.addr.toString(),kind:'function',addr:c.addr,name,owner,stats:c.stats || null,strings,
      evidence:ev,verifications:[],updates:[],fusion:null};
  }
  const canBatch=(c,i)=>plainInputs(c,owners[i]);
  // REG-TEXT-FOCUS (tests/pinpoint-text-focus.test.mjs)
  function namedInPassing(c, texts) {
    if (!texts.length) return false;
    lookup.preload(texts,[],[],false);
    const ids=new Map(), rows=Uint32Array.from(texts,text=>token(ids,text)<<1 | +!!lookup.text(text));
    return !!idBatch(mode.focus,rows,bits(c));
  }
  return {namedInPassing,build,inputs,universe,canBatch,project,preload,verify,relay,mergeFunctions,shapeSeeds,callers,localCores};
}

// REG-CALLER-VISITS (tests/wasm-auto-rank.test.mjs). A site getter can
// change the prior destination. Preserve strict key types and stop before
// invoking another destination getter when the current packet matches.
function freshEvidence(candidate,item) {
  // A Proxy can observe even a descriptor probe of the next entry.
  // End the input packet at the reserved handle, before another read.
  const keys=new Map([[item.detail.to,0]]), ids=[];
  candidate.evidence.some(e=>{
    if (e.code!==item.code) return false;
    const id=token(keys,e.detail?.to);
    ids.push(id);
    return id===0;
  });
  return !ids.length || idBatch(mode.prior,ids,0);
}

// ProgramIndex owns the adjacency lists and their work budget. Keep those
// callbacks outside scratch. Each native step admits edges before stats I/O,
// then orders and deduplicates the returned rows and scores their paths.
function callers(o, api, candidates, byKey, reasons, cancelled) {
  const {program} = o;
  const extra = [];
  const rows = candidates.map(c => {
    const items = c.fusion?.items || [];
    for (const it of items) extra.push(Number(it?.applied));
    return [c.strings?.length || 0,c.stats?.store,c.stats?.atomic,items.length];
  });
  const seed = batch(mode.seeds,rows,[Number(o.maxCallerHops),Number(o.callerNodeBudget),
    Number(o.callerWorkBudget)],extra);
  const [maxHops,nodeBudget,units,limit] = seed.header;
  const budget = o.callerWorkBudget instanceof WorkBudget ? o.callerWorkBudget : new WorkBudget({maxUnits:units});
  const opts = {budget,fields:o.fields,vtables:o.vtables,selRefs:o.selRefs};
  let frontier = seed.selected.map(({i,r}) => ({
    addr:candidates[i].addr, name:candidates[i].name, write:r[4], odds:r[5], proven:1,
  }));
  // Each complete adjacency list admits every new address exactly once.
  // Truncation ends traversal, so all IDs from previous lists are visited.
  const ids=new Map();
  for (const n of frontier) token(ids,n.addr.toString());
  const expanded = [], dirty = new Set();
  let partial = false, nodes = 0;
  const stop = reason => { partial = true; if (reason) reasons.push(reason); };
  for (let hop=1;hop<=maxHops && frontier.length && !partial;++hop) {
    if (budget.exhausted) { stop('caller-work-budget'); break; }
    const next = [];
    const sorted = batch(mode.frontier,frontier.map(n => [...columns(n.addr),n.write,0]));
    for (const {i:index} of sorted.selected) {
      const node = frontier[index];
      if (cancelled()) { stop('caller-cancelled'); break; }
      if (!budget.trySpend(1)) { stop('caller-work-budget'); break; }
      if (nodes>=nodeBudget) { stop('caller-node-budget'); break; }
      const direct = program.callersOf?.(node.addr,{limit,budget}) || [];
      const indirect = program.edgeKinds && typeof program.callersOf === 'function'
        ? program.callersOf(node.addr,{limit,include:program.edgeKinds.CANDIDATE,...opts}) || []
        : program.indirectCallersOf?.(node.addr,limit,opts) || [];
      const exhausted = direct.budgetExhausted || indirect.budgetExhausted || budget.exhausted;
      if (direct.complete===false || indirect.complete===false || exhausted) {
        stop(direct.incompleteReason);
        stop(indirect.incompleteReason);
        if (exhausted) stop('caller-work-budget');
      }
      const edges=[], tokens=[], first=ids.size;
      function append(list, fallback) {
        for (const edge of list) {
          const addr = address(typeof edge === 'object' ? edge?.addr : edge);
          if (addr == null) continue;
          const kind = edge?.kind || edge?.edgeKind || fallback;
          const key=addr.toString();
          tokens.push(token(ids,key));
          edges.push({edge,addr,kind,key,stats:null,name:null});
        }
      }
      append(direct,'direct');
      append(indirect,'address-taken');
      if (direct.length || indirect.length) byKey.get(node.addr.toString()).hasExpandedCallers = true;
      const admitted=tokens.length ? idBatch(mode.visits,tokens,first) : [];
      if (!admitted.length) { if (partial) break; continue; }
      for (const i of admitted) {
        const e=edges[i], range=program.functionRange?.(e.addr);
        if (range && typeof program.statsOf==='function') e.stats=program.statsOf(range.start,range.end);
      }
      const step=batch(mode.edges,Array.from(admitted,i=>{
        const e=edges[i];
        return [...columns(e.addr),e.stats?.store,e.stats?.atomic,kinds.indexOf(e.kind),tokens[i]];
      }),[nodes,nodeBudget,node.proven,hop,node.odds,0,first]);
      nodes=step.header[0];
      if (step.header[5]) stop('caller-node-budget');
      api.preload(step.selected.map(({i})=>{
        const e=edges[admitted[i]];
        e.name=o.symbols?.nameAt?.(e.addr) || null;
        return e.name;
      }));
      for (const {i,r} of step.selected) {
        const {edge,key,addr,stats,name,kind}=edges[admitted[i]];
        const code = r[8] ? 'fn-callee-match' : 'fn-callee-candidate';
        const item = evidence(code,r[9],{
          to:node.addr,toName:node.name || null,site:edge?.site ?? null,hop,edgeKind:kind,
          confidence:r[8] ? 'proven' : 'candidate',candidate:!r[8],via:hop+'-hop-'+kind,
        });
        const existing=byKey.get(key);
        let cand=existing;
        if (!cand) {
          cand = api.build({addr,name,stats,reasons:[],strings:[]});
          cand.hasWriteStats = !!r[6];
          candidates.push(cand);
          byKey.set(key,cand);
          expanded.push(cand);
        }
        cand.hop ??= hop;
        cand.edgeKind ||= kind;
        if (r[6]) cand.hasWriteStats = true;
        if (!existing || freshEvidence(cand,item)) {
          cand.evidence.push(item);
          dirty.add(cand);
        }
        next.push({addr,name,write:r[6],odds:r[10],proven:r[8]});
      }
      if (partial) break;
    }
    frontier = next;
  }
  // The native edge records carry the next frontier odds. Only the caller
  // of this traversal consumes the resulting candidate scores.
  if (dirty.size) o.autoEvidence.fuseBatch(dirty,{candidates:api.universe});
  const ordered = batch(mode.expanded,expanded.map(c => [...columns(c.addr),+!!c.hasWriteStats,0]));
  return {partial,expanded:ordered.selected.map(({i}) => expanded[i])};
}

export function autoLocationSeeds(goal, ranked) {
  const flags = goalFlags(goal,null,presetScopeLexicon.values.has(goal.id));
  return batch(mode.location,ranked.map(c => [encodeVendor(c?.vendor,flags)]),[flags]).selected.map(({i}) => ranked[i]);
}

function windowRows(starts, anchor) {
  const n = starts.length, size = n*16+1024*24;
  return requireAutoBatch('auto_function_window','hex_auto_function_window',size,(run,buffer,ptr) => {
    new BigUint64Array(buffer,ptr,n).set(starts);
    const count = run(ptr,size,n,anchor);
    if (count<0 || count>1024) return null;
    const view = new DataView(buffer,ptr+16*n);
    return Array.from({length:count},(_,i) => ({
      addr:view.getBigUint64(i*24,true),fallback:view.getFloat64(i*24+8,true),
      direction:view.getUint32(i*24+16,true),
    }));
  });
}
function localRows(rows, anchor) {
  const n = rows.length;
  const size = n*32 + 2*rows.reduce((len,row) => len+row.name.length,anchor.length);
  if (!n) return [];
  return requireAutoBatch('auto_function_local','hex_auto_function_local',size,(run,buffer,ptr) => {
    const view = new DataView(buffer,ptr,size);
    const units = new Uint16Array(buffer,ptr+32*n);
    let at = 0;
    const put = s => { for (let i=0;i<s.length;++i) units[at++] = s.charCodeAt(i); };
    put(anchor);
    rows.forEach((row,i) => {
      const p = i*32;
      view.setFloat64(p,row.size,true);
      view.setFloat64(p+8,row.fallback,true);
      view.setUint32(p+16,row.direction,true);
      view.setUint32(p+20,row.name.length,true);
      view.setUint32(p+24,+row.excluded,true);
      put(row.name);
    });
    if (run(ptr,size,n,anchor.length)) return null;
    const out = [];
    for (let i=0;i<n;++i) {
      if (view.getUint32(i*32+28,true)) out.push({i,size:view.getFloat64(i*32,true)});
    }
    return out;
  });
}

function localCores(candidates, o) {
  const {program,symbols} = o;
  const anchors = batch(mode.anchors,candidates.map(c => [+!!c.name,bits(c)])).selected;
  if (!anchors.length) return [];
  const list = symbols.functionStarts ?? symbols.funcs ?? symbols.listFunctions?.() ?? [];
  const starts = [];
  for (const item of list) {
    const va = address(item?.start ?? item);
    if (va != null && va>=0n && va<=0xffffffffffffffffn) starts.push(va);
  }
  if (!starts.length) return [];
  const excluded = new Set(candidates.map(c => c.key));
  function info(addr) {
    const range = program.functionRange?.(addr);
    const size = range?.start!=null && range?.end!=null ? Number(range.end-range.start) : 0;
    return {range,size};
  }
  function calleeCount(row,limit) {
    return row.size>0 ? program.calleesOf?.(row.range.start,row.range.end,limit)?.length || 0 : 0;
  }
  const wrappers = anchors.map(({i}) => ({c:candidates[i],...info(candidates[i].addr)}));
  const thin = batch(mode.thin,wrappers.map(row => [row.c.strings.length,row.size,calleeCount(row,5)]));
  const candidatesByAddress = new Map(), all = [];
  for (const {i} of thin.selected) {
    const {c} = wrappers[i];
    const neighbors = windowRows(starts,c.addr).map(row => ({
      ...row,name:symbols.nameAt?.(row.addr) || '',excluded:excluded.has(row.addr.toString()),...info(row.addr),
    }));
    for (const {i:index,size} of localRows(neighbors,c.name)) {
      const row = neighbors[index];
      all.push({c,addr:row.addr,id:token(candidatesByAddress,row.addr),size,callees:calleeCount(row,200)});
    }
  }
  const values = all.map(row => [row.id,row.size,row.callees,...columns(row.addr),...columns(row.c.addr)]);
  return batch(mode.local,values).selected.map(({i,r}) => {
    const {c,addr,size,callees} = all[i];
    return {addr,strength:r[6],detail:{anchor:c.addr,anchorName:c.name,distKb:r[7],size,callees,via:'va-locality-core'}};
  });
}
