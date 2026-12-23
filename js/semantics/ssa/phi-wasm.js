// @ts-check
import { getEngineMode, recordFallback } from '../../core/hex-engine-bridge.js';
import { runAutoBatch } from '../../core/wasm-auto-batch.js';

const MAX_WORK = 65536;
const MAX_BLOCKS = 32768;
const DOMAIN = 'auto_phi';

function oversized() {
  recordFallback('auto_phi:batch_limit');
  return null;
}

// The frontier comes from analyzeSemanticSsaDominance, including the virtual
// entry edge. Rank the opaque block IDs by UTF-16 code unit, never by locale
// or number. An unreachable target still charges one visit, hence sentinel n.
export function wasmPhiBlocks(definitions, frontier, reachable, remaining) {
  if (getEngineMode() === 'js' || !definitions.size || !reachable.size) return null;
  const n = reachable.size, variants = definitions.size;
  if (n > MAX_BLOCKS || variants > MAX_WORK || remaining < variants) return oversized();
  const ids = [...reachable].sort();
  const rank = new Map(ids.map((id, i) => [id, i]));
  let edges = 0, writes = 0;
  for (const id of ids) edges += frontier[id]?.length ?? 0;
  for (const defs of definitions.values()) writes += defs.size;
  if (edges > MAX_WORK || writes > MAX_WORK) return oversized();

  const input = new Uint32Array(n + 1 + edges + variants + 1 + writes);
  let cursor = n + 1;
  for (let i = 0; i < n; i++) {
    for (const target of frontier[ids[i]] ?? []) input[cursor++] = rank.get(target) ?? n;
    input[i + 1] = cursor - (n + 1);
  }
  const offsets = cursor;
  cursor += variants + 1;
  let v = 0;
  for (const defs of definitions.values()) {
    for (const block of defs) input[cursor++] = rank.get(block) ?? n;
    input[offsets + ++v] = cursor - (offsets + variants + 1);
  }

  const budget = Math.min(MAX_WORK, remaining);
  const capacity = Math.min(n * variants, edges * variants, budget);
  const output = input.length + n;
  const bytes = (output + 1 + variants + capacity) * 4;
  const result = runAutoBatch(DOMAIN, 'hex_auto_phi_blocks', bytes, (place, buffer, ptr) => {
    const rows = new Uint32Array(buffer, ptr, bytes / 4);
    rows.set(input);
    if (place(ptr, bytes, n, variants, edges, writes, budget) !== 0) return null;
    const ticks = rows[output];
    if (ticks < variants || ticks > budget) return null;
    let count = 0;
    for (let i = 0; i < variants; i++) {
      const end = rows[output + i + 1];
      if (end < count || end - count > n || end > capacity) return null;
      count = end;
    }
    const start = output + 1 + variants;
    for (let i = 0; i < count; i++) if (rows[start + i] >= n) return null;
    return rows.slice(output, start + count);
  });
  if (!result) return null;
  const blocks = new Map();
  v = 0;
  let j = 0;
  for (const key of definitions.keys()) {
    const phis = new Set();
    const end = result[++v];
    while (j < end) phis.add(ids[result[1 + variants + j++]]);
    blocks.set(key, phis);
  }
  return { blocks, ticks:result[0] };
}
