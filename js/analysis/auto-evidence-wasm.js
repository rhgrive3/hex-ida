// @ts-check
import { requireAutoBatch, runAutoBatch } from '../core/wasm-auto-batch.js';
import { getEngineMode, recordFallback } from '../core/hex-engine-bridge.js';

// Compute all goal columns together. Occurrences count towards the segment
// length, but a repeated token matches each query term only once.
export function scoreRttiNames(infos, queries) {
  if (!queries.length || queries.length > 32 || getEngineMode() === 'js') return null;
  const terms = new Map();
  for (let i = 0; i < queries.length; ++i) {
    for (const word of queries[i].all) {
      const pair = terms.get(word) || [0, 0];
      pair[queries[i].primary.includes(word) ? 0 : 1] |= 1 << i;
      terms.set(word, pair);
    }
  }
  const columns = queries.length;
  const scores = new Float64Array(columns * infos.length);
  const seen = new Set();
  function writeSegments(words, segments) {
    const at = words.length;
    words.push(0);
    if (!segments) return;
    for (const tokens of segments) {
      seen.clear();
      for (const token of tokens) {
        const masks = terms.get(token);
        if (masks) seen.add(masks);
      }
      if (!seen.size) continue;
      ++words[at];
      words.push(tokens.length, seen.size);
      for (const [p, s] of seen) words.push(p, s);
    }
  }
  for (let start = 0; start < infos.length;) {
    const words = [];
    let count = 0;
    while (count < 2048 && start + count < infos.length && words.length < 131072) {
      const info = infos[start + count++];
      words.push(info?.lambda ? 1 : 0);
      writeSegments(words, info?.segments);
      writeSegments(words, info?.full);
    }
    const out = count * columns;
    const bytes = out * 8 + words.length * 4;
    if (bytes > 2 * 1024 * 1024) {
      recordFallback('auto_rtti_scores:batch_limit');
      return null;
    }
    const ok = runAutoBatch('auto_rtti_scores', 'hex_auto_rtti_scores', bytes, (score, buffer, ptr) => {
      new Uint32Array(buffer, ptr + out * 8, words.length).set(words);
      if (score(ptr, bytes, count, columns) !== 0) return null;
      const result = new Float64Array(buffer, ptr, out);
      for (const value of result) if (!(value >= 0 && value <= 1)) return null;
      scores.set(result, start * columns);
      return true;
    });
    if (!ok) return null;
    start += count;
  }
  return scores;
}

// Cache only normalized helper IDs, never the addresses. A SymbolIndex can
// change names and addresses in place during an import.
const helperNames = new WeakMap();
export function resolveHelperNames(names, length, dictionary, resolve, autoWasm = false, parallel = false) {
  if (!autoWasm && (length < 64 || length > 1000000 || getEngineMode() === 'js')) return null;
  const sparse = autoWasm && parallel;
  const cached = helperNames.get(names);
  let snapshot = cached && cached.names.length === length && cached.dictionary === dictionary && cached.autoWasm === autoWasm && cached.sparse === sparse
    ? null : new Array(length);
  for (let i = 0; i < length; ++i) {
    const name = names[i];
    if (!snapshot && name !== cached.names[i]) snapshot = cached.names.slice();
    if (snapshot) snapshot[i] = name;
  }
  if (!snapshot) return cached.ids;
  const hits = sparse ? [] : null;
  const ids = hits ?? new Uint32Array(length);
  const capacity = Math.min(length, 4096);
  const words = new Uint32Array(34 * (capacity + dictionary.length));
  const bytes = new Uint8Array(words.buffer);
  const offsets = sparse ? null : new Uint32Array(capacity);
  let pos = 0;
  function write(text, id) {
    const n = text.length;
    words[pos++] = n;
    words[pos++] = id;
    for (let j = 0; j < n; ++j) {
      const c = text.charCodeAt(j);
      bytes[4 * pos + j] = c > 127 ? 128 : c;
    }
    pos += (n + 3) >>> 2;
  }
  for (const [name, id] of dictionary) write(name, id);
  const header = pos;
  for (let start = 0; start < length; start += 4096) {
    const count = Math.min(length - start, 4096);
    pos = header;
    for (let i = 0; i < count; ++i) {
      const raw = snapshot[start + i];
      const name = typeof raw === 'string' ? raw.trim() : '';
      if (offsets) offsets[i] = pos + 1;
      if (name.length > 128) {
        if (!autoWasm) ids[start + i] = resolve(raw);
        write('', 0);
      } else write(name, 0);
    }
    const invoke = autoWasm ? requireAutoBatch : runAutoBatch;
    const ok = invoke('auto_helper_ids', 'hex_auto_helper_ids', 4 * pos, (scan, buffer, ptr) => {
      const view = new Uint32Array(buffer, ptr, pos);
      view.set(words.subarray(0, pos));
      if (scan(ptr, 4 * pos, dictionary.length, sparse ? count | 0x80000000 : count)) return null;
      if (hits) {
        if (view[0] > count) return null;
        for (let i = 1; i <= 2 * view[0]; i += 2) {
          if (view[i] >= count || !view[i + 1]) return null;
          hits.push(start + view[i], view[i + 1]);
        }
      } else {
        for (let i = 0; i < count; ++i) ids[start + i] ||= view[offsets[i]];
      }
      return true;
    });
    if (!ok && !autoWasm) {
      // A lookup can invoke a getter, so use the same snapshot on fallback.
      for (let i = start; i < length; ++i) ids[i] = resolve(snapshot[i]);
      return ids;
    }
  }
  helperNames.set(names, { names:snapshot, ids, dictionary, autoWasm, sparse });
  return ids;
}
