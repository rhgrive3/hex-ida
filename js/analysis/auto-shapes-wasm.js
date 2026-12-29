// @ts-check
import { mergeChunkShapeScans } from '../scan-planner.js';
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';

const native = new WeakSet();
const W = 36;
// Offsets in the response row populated by rate() in auto_shapes.cpp.
const hintColumns = new Map([[1,1],[2,3],[4,4],[8,4],[16,5]]);
const roleName = [null, 'resource', 'damage-source', 'ambiguous'];
const goalMasks = new Map([['hp',1],['stamina',1],['mp',1],['ammo',1],['lives',1],['resource',8],['cooldown',2],['money',4],['score',4],
  ['item',8],['level',8],['attack',16],['damage',16]]);
const fields = ['size','decreases','increases','clamped','crossObject','scaled',
  'decreaseCrossObject','decreaseAmountFromCall','amountFromCall','amountFromImm',
  'usedAsAmount','usedScaled','usedCross','objectSpan','events','inBigObject'];
function send(data, cmd, n, m, input = data.byteLength, output = data.byteLength, start = 0) {
  const size = data.byteLength;
  requireAutoBatch('auto_shapes','hex_auto_shapes',size,(run,buffer,ptr) => {
    const bytes = new Uint8Array(buffer,ptr,size);
    const source = new Uint8Array(data.buffer,data.byteOffset,size);
    bytes.set(source.subarray(0,input));
    if (run(ptr,size,cmd,n,m) !== 0) return null;
    source.set(bytes.subarray(start,start+output),start);
    return true;
  });
}
function identity(v) {
  if (typeof v === 'string') return v || null;
  return typeof v === 'bigint' && v !== 0xffffffffn ? String(v) : null;
}
export function isAutoShapes(map) { return native.has(map); }

// Capture the two endpoints once. Each reducer receives all the events
// in its own group order. Only the native fold decides which are transfers.
function groupEvents(scan, out) {
  // REG-SHAPE-TRANSPORT (wasm-auto-shapes.test.mjs): 200001 rows exceed
  // the worker and hex_auto_shapes limit. Reject before allocating columns.
  const n = scan.count;
  if (!Number.isSafeInteger(n) || n < 0 || n > 200000) autoWasmRequired('auto_shapes','hex_auto_shapes');
  const base = scan.baseIdentity || scan.baseFamily || scan.objectIdentity;
  const source = scan.amtBaseIdentity || scan.amtBaseFamily || scan.amountBaseIdentity;
  const plan = new Uint32Array(9*n+1);
  const ids = new Map();
  const targets = new Array(n), amounts = new Array(n);
  function handle(value) {
    const name = value ?? 'unknown';
    let id = ids.get(name);
    if (id === undefined) ids.set(name,id = ids.size);
    return id;
  }
  const addresses = new BigUint64Array(n);
  for (let i = 0; i < n; ++i) {
    const target = scan.disp[i], amount = scan.amtDisp[i], addr = scan.addr[i];
    // REG-SHAPE-GROUPS: narrowing 2**32 to zero aliases distinct sites
    // or endpoints. Worker offsets are Int32 and addresses unsigned 64.
    if (target !== (target|0) || amount !== (amount|0) ||
        typeof addr !== 'bigint' || addr < 0n || addr > 0xffffffffffffffffn)
      autoWasmRequired('auto_shapes','hex_auto_shapes');
    addresses[i] = addr;
    plan[i] = handle(targets[i] = identity(base?.[i]));
    plan[n+i] = target;
    plan[2*n+i] = handle(amounts[i] = identity(source?.[i]));
    plan[3*n+i] = amount;
  }
  const sites = new Uint32Array(addresses.buffer);
  reduce(scan,out,false,targets,amounts,plan,sites);
  reduce(scan,out,true,amounts,targets,plan,sites);
}
function reduce(scan, out, amount, ids, peers, plan, sites) {
  const n = ids.length;
  send(plan,10,n,Number(amount),16*n,4*(3*n+1),16*n);
  const order = plan.subarray(4*n,5*n), edges = plan.subarray(5*n,6*n);
  const ends = plan.subarray(6*n,7*n), groups = plan[7*n];
  const offsets = new Int32Array(plan.buffer,amount ? n*12 : n*4,n);
  const peerOffsets = new Int32Array(plan.buffer,amount ? n*4 : n*12,n);
  const rows = [];
  let begin = 0;
  for (let start = 0; start < groups; start += 4096) {
    const count = Math.min(4096, groups-start);
    const end = ends[start+count-1], m = end-begin;
    const first = count*W;
    const data = new Uint32Array(first + 9*m);
    for (let k = 0; k < count; ++k) data[k] = ends[start+k]-begin;
    for (let j = begin; j < end; ++j) {
      const i = order[j], at = count + 9*(j-begin);
      data[at] = scan.flags[i];
      data[at+1] = scan.amtKind[i];
      data[at+2] = amount ? scan.amtSize?.[i] : scan.size[i];
      data[at+3] = amount ? scan.amtSpan?.[i] ?? scan.span?.[i] : scan.span?.[i];
      data[at+4] = sites[2*i];
      data[at+5] = edges[i]-begin;
      data[at+7] = i;
      data[at+8] = sites[2*i+1];
    }
    send(data,amount ? 12 : 11,count,m,4*(count+9*m),4*(first+m));
    for (let k = 0; k < count; ++k) {
      const at = k*W;
      if (!data[at+15]) continue;
      const lo = start+k ? ends[start+k-1] : 0;
      const id = ids[order[lo]], offset = offsets[order[lo]];
      const entry = {
        key: (amount ? 'amount:' : 'target:') + (id ?? 'unknown') + ':' + offset, offset, identity:id,
        identityKnown:id != null, amountFrom:new Map(), usedAgainst:new Map(), sites:[],
      };
      for (const [i,name] of fields.entries()) entry[name] = data[at+1+i];
      for (let j = lo; j < ends[start+k]; ++j) {
        const hits = data[first+j-begin];
        if (!hits) continue;
        const i = order[j];
        (amount ? entry.usedAgainst : entry.amountFrom).set((peers[i] ?? 'unknown') + ':' + peerOffsets[i],hits);
      }
      for (const i of data.subarray(at+17,at+17+Math.min(entry.events,8))) {
        entry.sites.push({addr:scan.addr[i],flags:scan.flags[i]});
      }
      if (data[at+33]) entry.increaseSites = Array.from(data.subarray(at+25,at+25+data[at+33]),i => ({addr:scan.addr[i]}));
      if (data[at+34]) entry.increaseSitesCapped = true;
      rows[data[at+35]] = entry;
    }
    begin = end;
  }
  for (const e of rows) if (e) out.set(e.key,e);
}
/** The events of every code region in one scan, so that the engine groups them together. */
export function joinShapeScans(region, scans) {
  if (scans.length === 1) return scans[0];
  const joined = mergeChunkShapeScans({ region, chunkResults:scans.filter(scan => scan.count > 0) });
  return Object.assign(joined, {
    capped:joined.capped || scans.some(scan => scan.capped),
    complete:scans.every(scan => scan.complete !== false && scan.completeness?.complete !== false),
    unsupported:scans.every(scan => scan.unsupported === true),
  });
}
export function foldAutoShapes(scan) {
  const out = new Map();
  const flags = new Uint32Array([+(scan == null), +!!scan?.cancelled, +!!scan?.capped,
    +!!scan?.unsupported, +(scan?.complete === false), +(scan?.completeness?.complete === false), 0, 0]);
  send(flags, 3, 1, 0);
  const reasons = [null, 'unsupported-architecture', 'capped', 'cancelled'];
  Object.defineProperties(out,{
    complete:{value:!!flags[6], configurable:true},
    capped:{value:!!scan?.capped, configurable:true}, unsupported:{value:scan?.unsupported === true, configurable:true},
    incompleteReason:{value:scan?.incompleteReason || reasons[flags[7]], configurable:true},
  });
  if (scan?.count && !scan.unsupported) {
    groupEvents(scan,out);
  }
  native.add(out);
  return out;
}

export function autoShapeIndex(map) {
  const rows = Array.from(map?.values() || []);
  const answers = new Map();
  const byMask = new Map([[1,[]],[2,[]],[4,[]],[8,[]],[16,[]]]);
  const n = rows.length;
  const api = {
    byGoal: (id, limit) => (byMask.get(goalMasks.get(id)) || []).slice(0,limit),
    evidence: (offset,id) => answers.get(offset)?.(goalMasks.get(id)) ?? null,
  };
  if (!n) return api;
  const keys = new Map(), offsets = new Map();
  const token = (dict, key) => {
    if (!dict.has(key)) dict.set(key,dict.size);
    return dict.get(key);
  };
  let m = 0;
  for (const e of rows) m += e.usedAgainst?.size || 0;
  // REG-SHAPE-FUSED. Input, join scratch and full results share one allocation.
  const d = new Float64Array(n*W+2*m);
  const plan = new Uint32Array(d.buffer,8*(17*n+m),5*n+m);
  let j = 0;
  for (const [i,e] of rows.entries()) {
    for (const [key,hits] of e.usedAgainst || []) {
      plan[5*n+j] = token(keys,'target:'+key);
      d[17*n+j] = hits;
      ++j;
    }
    const pair = (e.identity ?? 'unknown')+':'+e.offset;
    plan.set([token(keys,e.key),token(keys,'target:'+pair),token(keys,'amount:'+pair),
      +e.key.startsWith('target:'),token(offsets,e.offset)],5*i);
    d.set([Number(e.offset),e.size,Number(!!e.identityKnown),e.decreases,e.increases,e.clamped,e.crossObject,
      e.decreaseCrossObject ?? e.crossObject,e.decreaseAmountFromCall ?? e.amountFromCall,
      e.usedAsAmount,e.usedScaled,e.usedCross,e.inBigObject,e.events,0,j],17*i);
  }
  send(d,9,n,m,plan.byteOffset+plan.byteLength,8*W*n);
  for (const [i,e] of rows.entries()) {
    const at = i*W;
    const roles = {role:roleName[d[at+19]],resource:d[at+20],damage:d[at+21]};
    const complete = map.complete !== false;
    if (d[at+27]) {
      const entry = {...e,score:roles.resource,role:roles.role,roles,complete};
      byMask.get(8)[d[at+27]-1] = entry;
      for (let k=0;k<3;++k) if (d[at+6+k]) byMask.get(1<<k)[d[at+6+k]-1] = entry;
    }
    if (d[at+35]) byMask.get(16)[d[at+35]-1] = {...e,score:d[at+23],role:roles.role,roles,complete};
    if (!d[at+25]) continue;
    const offset = e.offset;
    answers.set(offset, mask => {
      const codes = [];
      const add = (code,detail,strength = 1) => codes.push({code,detail:{offset,...detail},strength});
      if (map.capped) add('loc-scan-capped',{complete:false});
      if (!e.identityKnown) add('loc-object-identity-unknown',{});
      const b = d[at+16]*W;
      const hint=d[at+(hintColumns.get(mask)??0)];
      if (hint===1) add('loc-container-head',{events:e.events,objectSpan:e.objectSpan});
      else if (hint===2) add('loc-role-conflict',{resource:d[b+30],damage:d[b+31],...(d[at+2]?{multipleObjects:true}:{})});
      else if (hint===3) {
        const k = d[at+15], v = rows[k];
        add('loc-damage-source',{usedAsAmount:v.usedAsAmount,crossObject:v.usedCross,scaled:v.usedScaled,
          against:Array.from(v.usedAgainst.keys()).slice(0,3),identityKnown:v.identityKnown},d[W*k+23]);
      } else if (hint===4 || hint===5) {
        const k = d[at+22], v = rows[k];
        add(hint===4 ? 'loc-resource-drain':'loc-self-resource',{decreases:v.decreases,increases:v.increases,
          clamped:v.clamped,identityKnown:v.identityKnown,...(hint===4?{crossObject:v.decreaseCrossObject ?? v.crossObject}:{})},d[W*k+17]);
      }
      return {codes,shape:e,complete};
    });
  }
  return api;
}
