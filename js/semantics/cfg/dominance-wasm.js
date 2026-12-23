// @ts-check
import { getEngineMode, recordFallback } from '../../core/hex-engine-bridge.js';
import { runAutoBatch } from '../../core/wasm-auto-batch.js';

const MAX_WORK = 65536;

// Only for canonical CFGs admitted by canBatchDominance. Index by block order so
// the engine can sort chains and frontiers without copying opaque ID strings.
export function wasmDominance(cfg, maxWork) {
  if (getEngineMode() === 'js') return null;
  const blocks = cfg.blocks, n = blocks.length;
  if (!n || n > 32768) {
    recordFallback('auto_dominance:block_limit');
    return null;
  }
  let edges = 0, preds = 0;
  const rank = new Map();
  for (let i = 0; i < n; i++) {
    const block = blocks[i];
    if (i && blocks[i - 1].id >= block.id) return null;
    rank.set(block.id, i);
    edges += block.successors.length;
    preds += block.predecessors.length;
  }
  if (edges > MAX_WORK || preds > edges) {
    recordFallback('auto_dominance:edge_limit');
    return null;
  }
  const entry = rank.get(cfg.entryBlockId);
  if (entry === undefined) return null;
  const pred = n + 1 + edges;
  const input = new Uint32Array(pred + n + 1 + preds);
  let to = n + 1, from = pred + n + 1;
  for (let i = 0; i < n; i++) {
    const { successors, predecessors } = blocks[i];
    const first = to;
    let sorted = true;
    for (const edge of successors) {
      const target = rank.get(edge.to);
      if (target === undefined) return null;
      if (to > first && input[to - 1] > target) sorted = false;
      input[to++] = target;
    }
    // #5763: edge keys contain separators. IDs embedding NUL can have
    // a different order from those keys, so DFS needs the bare target order.
    if (!sorted) input.subarray(first, to).sort();
    for (const id of predecessors) {
      const source = rank.get(id);
      if (source === undefined) return null;
      input[from++] = source;
    }
    input[i + 1] = to - (n + 1);
    input[pred + i + 1] = from - (pred + n + 1);
  }
  const budget = Math.min(maxWork, MAX_WORK);
  const capacity = Math.min(3 * n * n, budget * 2);
  const meta = input.length + 4 * n, start = 5 + 3 * n;
  const bytes = (meta + start + capacity) * 4;
  const out = runAutoBatch('auto_dominance', 'hex_auto_dominance', bytes, (compute, buffer, ptr) => {
    const rows = new Uint32Array(buffer, ptr, bytes / 4);
    rows.set(input);
    if (compute(ptr, bytes, n, edges, preds, entry, budget) !== 0) return null;
    const result = rows.subarray(meta);
    const [work, checks, count, chains, used] = result;
    if (!checks || checks > work || work > budget || !count || count > n ||
        count > chains || chains > used || used > capacity || (used - chains) % 2 ||
        result[5] !== entry || result[5 + n] !== n || result[5 + 2 * n + count - 1] !== chains) return null;
    for (let i = 0; i < count; i++) {
      if (result[5 + i] >= n || (i && result[5 + n + i] >= i)) return null;
      const end = result[5 + 2 * n + i];
      if (!end || end > chains || (i && end <= result[5 + 2 * n + i - 1])) return null;
    }
    for (let i = 0; i < used; i++) if (result[start + i] >= n) return null;
    return result.slice(0, start + used);
  });
  if (!out) return null;
  const [work, checks, count, chains, used] = out;
  const dominators = Object.create(null);
  const immediateDominators = Object.create(null);
  const dominanceFrontier = Object.create(null);
  const reachable = [], reversePostOrder = new Array(count);
  for (const { id } of blocks) {
    dominators[id] = null;
    immediateDominators[id] = null;
    dominanceFrontier[id] = [];
  }
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const id = blocks[out[5 + i]].id;
    reversePostOrder[i] = id;
    if (i) immediateDominators[id] = reversePostOrder[out[5 + n + i]];
    const end = out[5 + 2 * n + i];
    const chain = new Array(end - cursor);
    for (let j = 0; cursor < end; j++) chain[j] = blocks[out[start + cursor++]].id;
    dominators[id] = chain;
  }
  for (const { id } of blocks) {
    if (dominators[id]) reachable.push(id);
    else dominators[id] = [id];
  }
  for (let i = chains; i < used; i += 2) {
    dominanceFrontier[blocks[out[start + i]].id].push(blocks[out[start + i + 1]].id);
  }
  return { work, checks, result:{ reachable, reversePostOrder, dominators, immediateDominators, dominanceFrontier } };
}
