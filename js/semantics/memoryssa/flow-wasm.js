// @ts-check
import { getEngineMode, recordFallback } from '../../core/hex-engine-bridge.js';
import { runAutoBatch } from '../../core/wasm-auto-batch.js';

// Keep public strings and Symbols in JS. The worklist only compares IDs
// for equality, including seeds shared across unreachable components.
export function wasmMemoryFlow(preds, succs, roots, writes, disconnected, seedFor, phis, rounds) {
  if (getEngineMode() === 'js') return null;
  const n = preds.length;
  const active = [];
  for (let r = 0; r < writes.length; r++) if (disconnected || writes[r].size) active.push(r);
  if (!n || !active.length) return null;
  const edges = preds.reduce((total, list) => total + list.length, 0);
  if (edges > 65536 || n > 32768 || active.length > 1024 || n * active.length > 65536 ||
      succs.reduce((total, list) => total + list.length, 0) !== edges) {
    recordFallback('auto_memory_flow:batch_limit');
    return null;
  }
  const input = new Uint32Array(3 * n + 2 + 2 * edges + active.length * 2 * n);
  let pos = 0;
  for (const lists of [preds, succs]) {
    const start = pos;
    pos += n + 1;
    for (let b = 0; b < n; b++) {
      for (const id of lists[b]) {
        if (!Number.isInteger(id) || id < 0 || id >= n) return null;
        input[pos++] = id;
      }
      input[start + b + 1] = pos - start - n - 1;
    }
  }
  input.set(roots, pos);
  pos += n;
  const values = [null, ...phis];
  const index = new Map();
  const idFor = value => {
    let id = index.get(value);
    if (id === undefined) {
      id = values.length;
      values.push(value);
      index.set(value, id);
    }
    return id;
  };
  for (const r of active) {
    for (let b = 0; b < n; b++) input[pos++] = idFor(seedFor(b, r));
    for (const [b, value] of writes[r]) input[pos + b] = idFor(value);
    pos += n;
  }
  const stride = 2 * n + 1;
  const bytes = (pos + stride * active.length) * 4;
  const out = runAutoBatch('auto_memory_flow', 'hex_auto_memory_flow', bytes, (solve, buffer, ptr) => {
    const data = new Uint32Array(buffer, ptr, bytes / 4);
    data.set(input);
    if (solve(ptr, bytes, n, edges, active.length, Math.min(65536, rounds)) !== 0) return null;
    const rows = data.subarray(pos);
    let ticks = 0;
    for (let i = 0; i < rows.length; i += stride) {
      ticks += rows[i];
      if (rows[i] <= n || ticks > 65536) return null;
      for (let j = i + 1; j < i + stride; j++) {
        const id = rows[j];
        if (!id || id >= values.length || (id <= n && rows[i + id] !== id)) return null;
      }
    }
    return rows.slice();
  });
  if (!out) return null;
  const results = new Map();
  for (let i = 0; i < active.length; i++) {
    const at = i * stride;
    const incoming = new Array(n), outgoing = new Array(n);
    for (let b = 0; b < n; b++) {
      incoming[b] = values[out[at + 1 + b]];
      outgoing[b] = values[out[at + 1 + n + b]];
    }
    results.set(active[i], { ticks:out[at], incoming, outgoing });
  }
  return results;
}
