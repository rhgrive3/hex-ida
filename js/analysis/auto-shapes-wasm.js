// @ts-check
import { autoWasmRequired, requireAutoBatch } from '../core/wasm-auto-batch.js';

const native = new WeakSet();
const W = 36;
// Offsets in the response row populated by rate() in auto_shapes.cpp.
const hintColumns = new Map([[1,1],[2,3],[4,4],[8,4],[16,5]]);
const roleName = [null, 'resource', 'damage-source', 'ambiguous'];
const goalMasks = new Map([['hp',1],['stamina',1],['cooldown',2],['money',4],['score',4],
  ['item',8],['level',8],['attack',16],['damage',16]]);
const fields = ['size','decreases','increases','clamped','crossObject','scaled',
  'decreaseCrossObject','decreaseAmountFromCall','amountFromCall','amountFromImm',
  'usedAsAmount','usedScaled','usedCross','objectSpan','events','inBigObject'];
function send(data, cmd, n, m) {
  const size = data.byteLength;
  requireAutoBatch('auto_shapes','hex_auto_shapes',size,(run,buffer,ptr) => {
    const bytes = new Uint8Array(buffer,ptr,size);
    const source = new Uint8Array(data.buffer,data.byteOffset,size);
    bytes.set(source);
    if (run(ptr,size,cmd,n,m) !== 0) return null;
    source.set(bytes);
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
  const targets = new Map(), amounts = new Map(), addresses = new Map();
  const targetKeys = new Array(n), amountKeys = new Array(n);
  const sites = new Uint32Array(n);
  function append(groups, id, offset, i) {
    const key = (id ?? 'unknown') + ':' + offset;
    let group = groups.get(key);
    if (!group) groups.set(key,group = {key, identity:id, offset, rows:[]});
    group.rows.push(i);
    return group.key;
  }
  for (let i = 0; i < n; ++i) {
    targetKeys[i] = append(targets,identity(base?.[i]),scan.disp[i],i);
    amountKeys[i] = append(amounts,identity(source?.[i]),scan.amtDisp[i],i);
    const addr = scan.addr[i];
    let index = addresses.get(addr);
    if (index === undefined) addresses.set(addr,index = addresses.size);
    sites[i] = index;
  }
  reduce(scan,out,false,targets,amountKeys,sites);
  reduce(scan,out,true,amounts,targetKeys,sites);
}
function reduce(scan, out, amount, keys, peers, sites) {
  const rows = [];
  const groups = Array.from(keys.values());
  for (let start = 0; start < groups.length; start += 4096) {
    const chunk = groups.slice(start,start+4096);
    const m = chunk.reduce((total,g) => total + g.rows.length,0);
    const first = chunk.length*W;
    const data = new Uint32Array(first + 8*m);
    let j = 0;
    for (const [k,g] of chunk.entries()) {
      const edges = new Map();
      for (const i of g.rows) {
        const edge = peers[i];
        let edgeIndex = edges.get(edge);
        if (edgeIndex === undefined) edges.set(edge,edgeIndex = j);
        const at = first + 8*j++;
        data[at] = scan.flags[i];
        data[at+1] = scan.amtKind[i];
        data[at+2] = amount ? scan.amtSize?.[i] : scan.size[i];
        data[at+3] = amount ? scan.amtSpan?.[i] ?? scan.span?.[i] : scan.span?.[i];
        data[at+4] = sites[i];
        data[at+5] = edgeIndex;
        data[at+7] = i;
      }
      data[k*W] = j;
    }
    send(data,Number(amount),chunk.length,m);
    j = 0;
    for (const [k,g] of chunk.entries()) {
      const at = k*W;
      if (!data[at+15]) { j += g.rows.length; continue; }
      const entry = {
        key: (amount ? 'amount:' : 'target:') + g.key, offset:g.offset, identity:g.identity,
        identityKnown:g.identity != null, amountFrom:new Map(), usedAgainst:new Map(), sites:[],
      };
      for (const [i,name] of fields.entries()) entry[name] = data[at+1+i];
      for (const i of g.rows) {
        const hits = data[first+8*(j++)+6];
        if (hits) (amount ? entry.usedAgainst : entry.amountFrom).set(peers[i],hits);
      }
      for (const i of data.subarray(at+17,at+17+Math.min(entry.events,8))) {
        entry.sites.push({addr:scan.addr[i],flags:scan.flags[i]});
      }
      if (data[at+33]) entry.increaseSites = Array.from(data.subarray(at+25,at+25+data[at+33]),i => ({addr:scan.addr[i]}));
      if (data[at+34]) entry.increaseSitesCapped = true;
      rows[data[at+35]] = entry;
    }
  }
  for (const e of rows) if (e) out.set(e.key,e);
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
  const indices = new Map(), buckets = new Map(), answers = new Map();
  const byMask = new Map([[1,[]],[2,[]],[4,[]],[8,[]],[16,[]]]);
  const n = rows.length;
  const api = {
    byGoal: (id, limit) => (byMask.get(goalMasks.get(id)) || []).slice(0,limit),
    evidence: (offset,id) => answers.get(offset)?.(goalMasks.get(id)) ?? null,
  };
  if (!n) return api;
  let m = 0;
  for (const [i,e] of rows.entries()) {
    indices.set(e.key,i+1);
    if (!buckets.has(e.offset)) buckets.set(e.offset,i);
    m += e.usedAgainst?.size || 0;
  }
  const d = new Float64Array(n*W+2*m);
  let j = 0;
  for (const [i,e] of rows.entries()) {
    for (const [key,hits] of e.usedAgainst || []) {
      d.set([indices.get('target:'+key) || 0,hits],n*W+2*j++);
    }
    const peer = e.key.startsWith('target:') ? 'amount:' : 'target:';
    const other = indices.get(peer+(e.identity ?? 'unknown')+':'+e.offset);
    d.set([Number(e.offset),e.size,Number(!!e.identityKnown),e.decreases,e.increases,e.clamped,e.crossObject,
      e.decreaseCrossObject ?? e.crossObject,e.decreaseAmountFromCall ?? e.amountFromCall,
      e.usedAsAmount,e.usedScaled,e.usedCross,e.inBigObject,e.events,other || 0,j,buckets.get(e.offset)],i*W);
  }
  send(d,2,n,m);
  const resources = [];
  for (const [i,e] of rows.entries()) {
    const at = i*W;
    const roles = {role:roleName[d[at+19]],resource:d[at+20],damage:d[at+21]};
    const complete = map.complete !== false;
    if (d[at+27]) resources[d[at+27]-1] = { mask:d[at+34], entry:{...e,score:roles.resource,role:roles.role,roles,complete} };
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
  for (const {mask,entry} of resources) {
    for (const [flag,list] of byMask) if (mask & flag) list.push(entry);
  }
  return api;
}
