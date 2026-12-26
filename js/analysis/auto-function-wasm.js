// @ts-check
import { requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { GOALS, lookupForAutoGoal } from '../goals.js';
import { rankDictionary } from '../rank.js';
import { evidence } from '../evidence.js';
import { WorkBudget } from '../platform/work-budget.js';
import { presetScopeLexicon } from '../purpose-scope.js';
import { encodeVendor } from './auto-rank-run.js';
import { automaticLookups } from './auto-rank-lookup.js';
import { goalFlags } from './auto-rank-score.js';
import { scanLexicon } from './auto-rank-text.js';

const reasonCodes = ['', 'string-ref', 'name-match', 'callee-name', 'caller-name', 'calls-match',
  'called-by-match', 'numeric', 'popular', 'size-penalty', 'vendor', 'crypto-const'];
const outputs = ['', 'fn-string-ref', 'fn-name-match', 'fn-callee-match', 'fn-caller-match',
  'fn-numeric', 'fn-called-often', 'fn-too-large', 'third-party-class', 'library-prefix-class', 'fn-crypto-const'];
const structure = ['fn-writes-field', 'fn-field-rmw-clamped', 'fn-field-rmw', 'fn-store-observed',
  'fn-formula-verified', 'fn-name-exact', 'fn-selector', 'fn-string-ref', 'fn-string-exclusive',
  'fn-string-relay', 'fn-caller-write-target', 'fn-name-match', 'fn-owner-class'];
const kinds = ['', 'direct', 'indirect-resolved', 'tail'];
const W = 16;
const mode = { reasons:0, seeds:1, frontier:2, admission:3, edges:4, expanded:5,
  verify:6, relay:7, anchors:8, shapes:9, strengths:10, location:11, ranked:12, thin:13, local:14 };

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
function scalar(v) { return typeof v === 'number' ? v : NaN; }
function labels(strings, flags, vendor, total, role) {
  if (!strings.length) return [];
  const ids = new Map();
  let bytes = 65540 + strings.length * 41;
  const rows = Array.from(strings, s => {
    const text = s?.text;
    const type = text == null ? 0 : typeof text === 'string' ? 1 : 2;
    const body = type === 1 ? text : '';
    if (!ids.has(text)) ids.set(text,ids.size);
    bytes += body.length * 2;
    return {body, type, id:ids.get(text), users:s?.users == null ? 0 : scalar(s.users), score:scalar(s?.score)};
  });
  bytes = Math.ceil(bytes/4)*4;
  return requireAutoBatch('auto_function_labels','hex_auto_function_labels',bytes,(run, buffer, ptr) => {
    const view = new DataView(buffer,ptr,bytes);
    const words = new Uint16Array(buffer,ptr,bytes/2);
    // Fixed records followed by UTF-16 bodies.
    let at = rows.length*20;
    for (let i=0;i<rows.length;++i) {
      const r = rows[i], p = i*40;
      view.setFloat64(p,r.users,true);
      view.setFloat64(p+8,r.score,true);
      view.setUint32(p+24,r.body.length,true);
      view.setUint32(p+28,r.id,true);
      view.setUint32(p+32,r.type,true);
      for (let j=0;j<r.body.length;++j) words[at++]=r.body.charCodeAt(j);
    }
    const used = run(ptr,bytes,rows.length,flags,vendor,total,role);
    if (used<0 || used>rows.length) return null;
    const out = new Array(used);
    for (let i=0;i<rows.length;++i) {
      const order = view.getUint32(i*40+36,true);
      if (order) out[order-1]={i,lr:view.getFloat64(i*40+16,true)};
    }
    return out;
  });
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
    if (!ids.has(fn)) ids.set(fn,ids.size);
    sites.push({sh,addr:fn,id:ids.get(fn)});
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
function strengths(kind, scores) {
  return batch(mode.strengths,scores.map(value => [kind,scalar(value)])).selected.map(({r}) => r[2]);
}
export function autoFunctions(o, goal, ranked) {
  const dict = rankDictionary(), column = GOALS.findIndex(g => g.id === goal.id);
  const lookup = lookupForAutoGoal(goal) || automaticLookups(dict).forGoal(goal);
  const flags = goalFlags(goal,o.program,presetScopeLexicon.values.has(goal.id));
  const rawTotal = Number(o.functionCount || o.symbols?.functionCount || 2000);
  const universe = batch(mode.reasons,[],[rawTotal]).header[0];
  const names = new Map([[null,{flags:1,length:0}]]);
  function preload(values) {
    const texts = [...new Set(values)].filter(t => t && !names.has(t));
    for (const hit of scanLexicon(dict,texts,17,column)) names.set(texts[hit.index],hit);
  }
  const inputs = batch(mode.ranked,ranked.map(c => [+(c?.addr != null)])).selected.map(({i}) => ranked[i]);
  preload(inputs.map(c => c.name));
  const owners=o.fields ? o.autoEvidence.location.ownersFor(o.fields,inputs) : [];
  function build(c,index) {
    const ev = [], owner = !o.fields ? null : index==null ? o.autoEvidence.location.ownerOf(o.fields,c.addr) : owners[index];
    const name = c.name || null;
    preload([name]);
    const details = names.get(name);
    const reasons = c.reasons || [];
    const rows = reasons.map(r => [reasonCodes.indexOf(r.code) < 0 ? 0 : reasonCodes.indexOf(r.code), r.points]);
    const low = +!!(c.vendor?.confidence && c.vendor.confidence !== 'high');
    for (const {i,r} of batch(mode.reasons,rows,[rawTotal,low]).selected) {
      const detail = reasons[i].detail;
      const value = r[2] === 1 && detail?.text ? {...detail,sourceKey:'string:'+detail.text} : detail;
      ev.push(evidence(outputs[r[2]],r[3],value));
    }
    const strings = c.strings || [];
    for (const {i,lr} of labels(strings,flags,encodeVendor(c.vendor),universe,details.flags)) {
      const {text,addr,site,users} = strings[i];
      ev.push(evidence('fn-string-exclusive',1,{text,addr,site,users,of:universe,sourceKey:'string:'+text},lr));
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
  return {build,inputs,universe,preload,verify,relay,strengths,shapeSeeds,callers,localCores};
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
  const visited = new Set(frontier.map(n => n.addr.toString()));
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
      const edges = [];
      function append(list, fallback) {
        for (const edge of list) {
          const addr = address(typeof edge === 'object' ? edge?.addr : edge);
          if (addr == null) continue;
          const kind = edge?.kind || edge?.edgeKind || fallback;
          edges.push({edge,addr,kind,key:addr.toString()});
        }
      }
      append(direct,'direct');
      append(indirect,'address-taken');
      if (direct.length || indirect.length) byKey.get(node.addr.toString()).hasExpandedCallers = true;
      const admitted = batch(mode.admission,edges.map(e => [+(e.addr===node.addr),+visited.has(e.key)]));
      const ids = new Map();
      const available = admitted.selected.map(({i}) => {
        const e = edges[i], range = program.functionRange?.(e.addr);
        const stats = range && typeof program.statsOf === 'function' ? program.statsOf(range.start,range.end) : null;
        if (!ids.has(e.addr)) ids.set(e.addr,ids.size);
        return {...e,stats};
      });
      const step = batch(mode.edges,available.map(e => [...columns(e.addr),e.stats?.store,
        e.stats?.atomic,kinds.indexOf(e.kind),ids.get(e.addr)]),[nodes,nodeBudget,node.proven,hop,node.odds]);
      nodes = step.header[0];
      if (step.header[5]) stop('caller-node-budget');
      const selected = step.selected.map(({i,r}) => {
        const e = available[i];
        return {...e,r,name:o.symbols?.nameAt?.(e.addr) || null};
      });
      api.preload(selected.map(e => e.name));
      for (const {edge,key,addr,stats,name,kind,r} of selected) {
        visited.add(key);
        const code = r[8] ? 'fn-callee-match' : 'fn-callee-candidate';
        const item = evidence(code,r[9],{
          to:node.addr,toName:node.name || null,site:edge?.site ?? null,hop,edgeKind:kind,
          confidence:r[8] ? 'proven' : 'candidate',candidate:!r[8],via:hop+'-hop-'+kind,
        });
        let cand = byKey.get(key);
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
        if (!cand.evidence.some(e => e.code===code && e.detail?.to===node.addr)) {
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
  return batch(mode.location,ranked.map(c => [encodeVendor(c?.vendor)]),[flags]).selected.map(({i}) => ranked[i]);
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
      if (!candidatesByAddress.has(row.addr)) candidatesByAddress.set(row.addr,candidatesByAddress.size);
      all.push({c,addr:row.addr,id:candidatesByAddress.get(row.addr),size,callees:calleeCount(row,200)});
    }
  }
  const values = all.map(row => [row.id,row.size,row.callees,...columns(row.addr),...columns(row.c.addr)]);
  return batch(mode.local,values).selected.map(({i,r}) => {
    const {c,addr,size,callees} = all[i];
    return {addr,strength:r[6],detail:{anchor:c.addr,anchorName:c.name,distKb:r[7],size,callees,via:'va-locality-core'}};
  });
}
