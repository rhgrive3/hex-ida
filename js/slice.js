/*
 * slice.js — 「その値は、どこから来て、どこへ行くのか」だけを残す。
 *
 * 初心者に見せるべきものは、1 万個の関数がつながった巨大な図ではない。
 *
 *     報酬 100
 *        ↓
 *     addCoins(amount)
 *        ↓
 *     いまの値 1,200 に足す
 *        ↓
 *     PlayerData.coins へ書き戻す
 *
 * この 4 段だけ。ここは IR / SSA / Memory SSA の上で、
 * 「答えに関係のある命令」だけを取り出す層。
 */

import { OP, VK } from './ir.js';

const DEFAULT_LIMIT = 400;

function isPrimitiveFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function positiveLimit(value, fallback, minimum = 1) {
  if (!isPrimitiveFiniteNumber(value) || value <= 0) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function boundedMemoryLimit(value, fallback, maximum) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return fallback;
  return Math.max(1, Math.min(maximum, value));
}

export function memoryOrigins(node, opts = {}) {
  const maxNodes=boundedMemoryLimit(opts.maxNodes,1024,10000);
  // Keep the established explicit zero-edge contract while allowing positive
  // budgets to drain destinations admitted by their final permitted edge.
  const maxEdges=opts.maxEdges===0?0:boundedMemoryLimit(opts.maxEdges,2048,20000);
  const seen=new Set(), stack=node?[node]:[], stores=[], clobbers=[];
  let edges=0,truncated=false,phiCount=0;
  while(stack.length){
    // maxEdges is enforced while queueing incoming edges. A destination that
    // was admitted by the last permitted edge must still be processed.
    if(seen.size>=maxNodes){truncated=true;break;}
    const cur=stack.pop(); if(!cur||seen.has(cur))continue; seen.add(cur);
    if(cur.kind==='store'){if(cur.inst)stores.push(cur.inst);continue;}
    if(cur.kind==='clobber'||cur.kind==='unknown'){if(cur.inst)clobbers.push(cur.inst);continue;}
    if(cur.kind==='phi'){
      phiCount++;
      for(const inc of cur.incoming||[]){edges++;if(edges>maxEdges){truncated=true;break;}if(inc?.node&&!seen.has(inc.node))stack.push(inc.node);}
    }
  }
  const alternatives=stores.length+clobbers.length;
  return {stores,clobbers,truncated,nodes:seen.size,edges,branchDependent:phiCount>0&&alternatives>1,ambiguous:alternatives>1,alternatives};
}

export function backwardSlice(ir, seed, opts) {
  const o = opts || {};
  const limit = positiveLimit(o.limit, DEFAULT_LIMIT);
  const throughMemory = o.throughMemory !== false;
  const seenInst = new Set();
  const seenValue = new Set();
  const instructions = [];
  const values = [];
  const stack = [];
  let truncated = false;
  const memoryAlternatives = [];
  let memoryTraversalTruncated = false;
  const pushValue = (v) => { if (v && !seenValue.has(v.id)) stack.push({ v }); };
  const pushInst = (i) => { if (i && !seenInst.has(i.id)) stack.push({ i }); };
  if (seed && seed.op) pushInst(seed); else if (seed) pushValue(seed);
  while (stack.length) {
    if (instructions.length >= limit) { truncated = true; break; }
    const job = stack.pop();
    if (job.v) {
      const v = job.v;
      if (seenValue.has(v.id)) continue;
      seenValue.add(v.id); values.push(v);
      if (v.def) pushInst(v.def);
      continue;
    }
    const inst = job.i;
    if (seenInst.has(inst.id)) continue;
    seenInst.add(inst.id); instructions.push(inst);
    for (const a of inst.args || []) if (a && a.value) pushValue(a.value);
    if (inst.addr) {
      if (inst.addr.base) pushValue(inst.addr.base);
      if (inst.addr.index) pushValue(inst.addr.index);
    }
    if (throughMemory && inst.op === OP.LOAD && inst.memUse) {
      const origins=memoryOrigins(inst.memUse,{maxNodes:o.memoryNodeLimit,maxEdges:o.memoryEdgeLimit});
      for(const origin of origins.stores) pushInst(origin);
      for(const clobber of origins.clobbers) pushInst(clobber);
      if(origins.ambiguous||origins.truncated) memoryAlternatives.push({loadId:inst.id,row:inst.row,...origins});
      if(origins.truncated) memoryTraversalTruncated=true;
    }
    if (inst.op === OP.PHI) for (const inc of inst.incoming || []) pushValue(inc.value);
  }
  instructions.sort(byPosition);
  return { instructions, values, truncated:truncated||memoryTraversalTruncated, seed, memoryAlternatives, memoryAmbiguous:memoryAlternatives.some((x)=>x.ambiguous), memoryTraversalTruncated };
}

function memoryNodeContainsStore(node, store, opts = {}, memo = null) {
  if (!node) return { found: false, truncated: false };
  if (memo?.has(node)) return memo.get(node);
  const maxNodes = boundedMemoryLimit(opts.maxNodes, 1024, 10000);
  const maxEdges = opts.maxEdges === 0 ? 0 : boundedMemoryLimit(opts.maxEdges, 2048, 20000);
  const seen = new Set();
  const stack = [node];
  let edges = 0;
  let truncated = false;
  let found = false;
  while (stack.length > 0) {
    if (seen.size >= maxNodes) { truncated = true; break; }
    const cur = stack.pop();
    if (!cur || seen.has(cur)) continue;
    if (memo?.has(cur)) {
      const cached = memo.get(cur);
      if (cached.found) { found = true; break; }
      if (cached.truncated) truncated = true;
      seen.add(cur);
      continue;
    }
    seen.add(cur);
    if (cur.kind === 'store') {
      if (cur.inst === store) { found = true; break; }
      continue;
    }
    if (cur.kind !== 'phi') continue;
    for (const incoming of cur.incoming || []) {
      edges++;
      if (edges > maxEdges) { truncated = true; break; }
      if (incoming && incoming.node && !seen.has(incoming.node)) stack.push(incoming.node);
    }
    if (truncated) break;
  }
  const res = { found, truncated };
  if (memo) memo.set(node, res);
  return res;
}

export function forwardSlice(ir, seed, opts) {
  const o = opts || {};
  const limit = positiveLimit(o.limit, DEFAULT_LIMIT);
  const memoryOpts = { maxNodes: o.memoryNodeLimit, maxEdges: o.memoryEdgeLimit };
  const seenInst = new Set();
  const instructions = [];
  const stack = [];
  let truncated = false;
  const start = seed && seed.op ? (seed.dst ? [seed.dst] : []) : (seed ? [seed] : []);
  for (const v of start) for (const u of v.uses || []) stack.push(u);
  if (seed && seed.op) { seenInst.add(seed.id); instructions.push(seed); }

  const readersByLoc = new Map();
  for (const inst of ir.instructions) {
    if (inst.op !== OP.LOAD || !inst.loc) continue;
    let list = readersByLoc.get(inst.loc.key);
    if (!list) { list = []; readersByLoc.set(inst.loc.key, list); }
    list.push(inst);
  }
  const storeReachMemo = new WeakMap();
  const pushReaders = (store) => {
    if (!store || store.op !== OP.STORE || !store.loc) return;
    let memo = storeReachMemo.get(store);
    if (!memo) { memo = new Map(); storeReachMemo.set(store, memo); }
    for (const reader of readersByLoc.get(store.loc.key) || []) {
      const check = memoryNodeContainsStore(reader.memUse, store, memoryOpts, memo);
      if (check.truncated) truncated = true;
      if (check.found) stack.push(reader);
    }
  };
  if (seed && seed.op === OP.STORE) pushReaders(seed);

  while (stack.length) {
    if (instructions.length >= limit) { truncated = true; break; }
    const inst = stack.pop();
    if (!inst || seenInst.has(inst.id)) continue;
    seenInst.add(inst.id); instructions.push(inst);
    if (inst.dst) for (const u of inst.dst.uses || []) stack.push(u);
    if (inst.op === OP.STORE) pushReaders(inst);
  }
  instructions.sort(byPosition);
  return { instructions, truncated, seed };
}

function byPosition(a, b) {
  if (a.block !== b.block) return a.block - b.block;
  return (a.row || 0) - (b.row || 0);
}

const COMPUTE_SUB = {
  add: 'add', sub: 'sub', mul: 'mul', sdiv: 'div', udiv: 'div',
  and: 'mask', or: 'mask', xor: 'mask', bic: 'mask',
  shl: 'scale', lshr: 'scale', ashr: 'scale', ror: 'rotate',
  fadd: 'add', fsub: 'sub', fmul: 'mul', fdiv: 'div',
  smull: 'mul', umull: 'mul', smulh: 'mul', umulh: 'mul',
};

function stepOf(inst) {
  switch (inst.op) {
    case OP.LOAD:
      return { kind: 'read', row: inst.row, address: inst.address, location: inst.loc || null, slot: inst.slot ? inst.slot.name : null, size: inst.extra ? inst.extra.size : null, value: inst.dst };
    case OP.STORE:
      return { kind: 'write', row: inst.row, address: inst.address, location: inst.loc || null, slot: inst.slot ? inst.slot.name : null, size: inst.extra ? inst.extra.size : null, value: inst.args[0] ? inst.args[0].value : null };
    case OP.CALL:
      return { kind: 'call', row: inst.row, address: inst.address, target: inst.extra ? inst.extra.target : null, indirect: !!(inst.extra && inst.extra.indirect), value: inst.dst };
    case OP.BIN:
      return { kind: 'compute', row: inst.row, address: inst.address, op: COMPUTE_SUB[inst.sub] || inst.sub, sub: inst.sub, operands: inst.args.map((a) => a.value), value: inst.dst };
    case OP.MAC:
      return { kind: 'compute', row: inst.row, address: inst.address, op: 'mac', sub: inst.sub, operands: inst.args.map((a) => a.value), value: inst.dst };
    case OP.UN:
      if (/^[su]xt/.test(inst.sub || '')) return null;
      return { kind: 'compute', row: inst.row, address: inst.address, op: inst.sub, sub: inst.sub, operands: inst.args.map((a) => a.value), value: inst.dst };
    case OP.SEL:
      return { kind: clampLike(inst) ? 'clamp' : 'choose', row: inst.row, address: inst.address, cond: inst.cond, operands: inst.args.slice(0, 2).map((a) => a.value), value: inst.dst };
    case OP.PHI:
      return { kind: 'merge', row: inst.row, from: (inst.incoming || []).map((i) => i.from), value: inst.dst };
    case OP.CONST:
      return { kind: 'const', row: inst.row, address: inst.address, value: inst.dst };
    case OP.ADDR:
      return null;
    case OP.UNKNOWN:
      return { kind: 'unknown', row: inst.row, address: inst.address, mnemonic: inst.extra ? inst.extra.mnemonic : null, value: inst.dst };
    default:
      return null;
  }
}

const ORDERED_CLAMP_CONDS = new Set(['gt', 'ge', 'lt', 'le', 'hi', 'hs', 'cs', 'lo', 'cc', 'ls']);

function clampLike(inst) {
  const cond = String(inst?.cond || '').toLowerCase();
  if (!ORDERED_CLAMP_CONDS.has(cond)) return false;
  const flags = inst.args[2] && inst.args[2].value;
  const cmp = flags && flags.def;
  if (!cmp || cmp.op !== OP.CMP) return false;
  const cmpIds = new Set(cmp.args.map((a) => (a.value ? a.value.id : -1)));
  const pickedIds = new Set(inst.args.slice(0, 2).map((a) => (a.value ? a.value.id : -2)));
  // A clamp selects two DIFFERENT compared operands. Picking the same value on
  // both arms is an unconditional copy, so counting one id twice (or one value
  // object twice) must not read as "both bounds used" (#5806).
  if (pickedIds.size !== 2) return false;
  let matched = 0;
  for (const id of pickedIds) if (cmpIds.has(id)) matched++;
  return matched === 2;
}

export function valueChain(ir, seed, opts) {
  const o = opts || {};
  const slice = backwardSlice(ir, seed, o);
  const steps = [];
  for (const inst of slice.instructions) { const step = stepOf(inst); if (step) steps.push(step); }
  const addressOnly = new Set();
  const addressQueue = [];
  const rememberAddressValue = (value) => {
    if (!value || addressOnly.has(value.id)) return;
    addressOnly.add(value.id);
    addressQueue.push(value);
  };
  for (const inst of slice.instructions) {
    if (inst.addr && inst.addr.base) rememberAddressValue(inst.addr.base);
    if (inst.addr && inst.addr.index) rememberAddressValue(inst.addr.index);
  }
  while (addressQueue.length) {
    const value = addressQueue.pop();
    const def = value && value.def;
    if (!def) continue;
    for (const a of def.args || []) if (a && a.value) rememberAddressValue(a.value);
  }
  for (const inst of slice.instructions) {
    if (inst.dst && addressOnly.has(inst.dst.id)) continue;
    for (const a of inst.args || []) if (a && a.value) addressOnly.delete(a.value.id);
  }
  const argValues = slice.values.filter((v) => v.kind === VK.ARG && v.reg && v.reg !== 'sp' && v.reg !== 'nzcv' && v.reg !== 'x29' && !addressOnly.has(v.id));
  for (const v of argValues) {
    if (steps.some((s) => s.value === v)) continue;
    steps.unshift({ kind: 'arg', reg: v.reg, value: v, row: ir.blocks[0] ? ir.blocks[0].startRow : 0 });
  }
  if (seed && seed.op === OP.STORE) {
    const i = steps.findIndex((s) => s.kind === 'write' && s.row === seed.row);
    if (i >= 0 && i !== steps.length - 1) steps.push(steps.splice(i, 1)[0]);
  }
  return { steps, truncated: slice.truncated, memoryAmbiguous:!!slice.memoryAmbiguous, memoryAlternatives:slice.memoryAlternatives||[], source: steps.length ? steps[0] : null, sink: steps.length ? steps[steps.length - 1] : null };
}

const WEIGHT = {
  write: 100, read: 90, call: 80, clamp: 70, choose: 55,
  compute: 50, merge: 30, arg: 45, const: 20, unknown: 60,
};

export function causalChain(ir, seed, opts) {
  const o = opts || {};
  const limit = positiveLimit(o.limit, 8, 2);
  const chain = valueChain(ir, seed, Object.assign({}, o, { limit: o.sliceLimit || DEFAULT_LIMIT }));
  const steps = chain.steps;
  if (steps.length <= limit) return { steps, elided: 0, truncated: chain.truncated, memoryAmbiguous:chain.memoryAmbiguous, memoryAlternatives:chain.memoryAlternatives };
  const first = steps[0];
  const last = steps[steps.length - 1];
  const middle = steps.slice(1, -1)
    .map((s, i) => ({ s, i, w: WEIGHT[s.kind] || 10 }))
    .sort((a, b) => (b.w - a.w) || (a.i - b.i))
    .slice(0, limit - 2)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.s);
  return { steps: [first, ...middle, last], elided: steps.length - (middle.length + 2), truncated: chain.truncated, memoryAmbiguous:chain.memoryAmbiguous, memoryAlternatives:chain.memoryAlternatives };
}

export function findPaths(graph, from, to, opts) {
  const o = opts || {};
  const maxDepth = Math.max(1, Math.min(12, isPrimitiveFiniteNumber(o.maxDepth) ? o.maxDepth : 6));
  const maxPaths = Math.max(1, Math.min(32, isPrimitiveFiniteNumber(o.maxPaths) ? o.maxPaths : 8));
  const maxVisited = Math.max(16, Math.min(20000, isPrimitiveFiniteNumber(o.maxVisited) ? o.maxVisited : 20000));
  if (from == null || to == null) return [];
  const paths = [];
  const queue = [[from]];
  let head = 0;
  let seen = 0;
  while (head < queue.length && paths.length < maxPaths && seen < maxVisited) {
    const path = queue[head++];
    // Release the slot so a bounded frontier does not retain visited path objects.
    queue[head - 1] = null;
    const headNode = path[path.length - 1];
    seen++;
    if (headNode === to) { paths.push(path); continue; }
    if (path.length >= maxDepth) continue;
    let next = [];
    try { next = graph.calleesOf(headNode) || []; } catch { next = []; }
    for (const item of next) {
      // Bound the frontier by the same visited budget: never hold more
      // pending paths than the remaining visit budget allows. Without this,
      // one high fan-out expansion can allocate far beyond maxVisited.
      if (seen + (queue.length - head) >= maxVisited) break;
      if (paths.length >= maxPaths) break;
      const n = item && item.addr != null ? item.addr : item;
      if (n == null || path.some((p) => p === n)) continue;
      queue.push(path.concat([n]));
    }
  }
  return paths.sort((a, b) => a.length - b.length);
}
