// @ts-check
import { MAX_SUBSTRING_ROWS, MAX_SUBSTRING_UNITS, mergeFunctionSubstrings,
  functionSubstringCandidates } from './function-substrings.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { nextTurn } from '../core/steps.js';

// REG-FUNCTION-SEARCH-WORKER (tests/ui/explorer-query-regressions.mjs).
// The 153,492-row view has 42,619 real labels. Send only display labels
// in bounded turns. Never wait for worker startup or query a partial index.
const building = new WeakMap();
const snapshots = new WeakMap();
const BATCH_ROWS = 8192;
const BATCH_UNITS = 128 * 1024;

export function clearFunctionSearch(app, index = null) {
  const job = building.get(app);
  if (job && (!index || job.index === index)) job.close();
}

function current(snapshot, index) {
  const { app, symbols, store, file, slice, entries, length } = snapshot;
  return snapshots.get(index) === snapshot && app.symbols === symbols
    && index.entries === entries && entries.length === length
    && store?.get?.('file') === file && store?.get?.('sliceIndex') === slice;
}

/** The optional signal owns the build, not an individual keystroke. */
export function prepareFunctionSearch(app, index, signal = null) {
  clearFunctionSearch(app);
  snapshots.delete(index);
  const { entries } = index;
  const length = entries.length;
  if (length < 32768 || length > MAX_SUBSTRING_ROWS || signal?.aborted || typeof Worker !== 'function') return;

  const symbols = app.symbols;
  const store = app.store;
  const file = store?.get?.('file'), slice = store?.get?.('sliceIndex');
  const snapshot = { app, symbols, store, file, slice, entries, length, labels:null };
  snapshots.set(index, snapshot);
  const expectedEnds = new Uint32Array(BATCH_ROWS);
  const parts = [];
  let offset = 0, units = 0, start = 0, batch = 0;
  let worker, unsubscribe, timer;
  const job = { index, close };
  building.set(app, job);
  function close() {
    if (building.get(app) !== job) return;
    building.delete(app);
    if (!snapshot.labels && snapshots.get(index) === snapshot) snapshots.delete(index);
    clearTimeout(timer);
    signal?.removeEventListener('abort', close);
    unsubscribe?.();
    if (worker) {
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
    }
  }

  function sendPart() {
    start = offset;
    batch = 0;
    const names = [];
    let demangled = null;
    while (offset < length && offset - start < BATCH_ROWS) {
      const entry = entries[offset];
      const name = entry.syntheticName ? null : entry.nameLower;
      const alias = entry.demangledLower;
      const size = (name ? name.length + 1 : 0) + (alias && alias !== name ? alias.length + 1 : 0);
      if (size > BATCH_UNITS || units + size > MAX_SUBSTRING_UNITS) return close();
      if (batch + size > BATCH_UNITS) break;
      if (alias) {
        demangled ??= [];
        demangled[offset - start] = alias;
      }
      names.push(name);
      batch += size;
      expectedEnds[offset - start] = batch;
      units += size;
      offset++;
    }
    if (demangled) demangled.length = names.length;
    worker.postMessage({ start, names, demangled });
  }

  function receive({ data }) {
    if (building.get(app) !== job || !current(snapshot, index)) return close();
    const part = data?.part;
    if (!part || data.start !== start || part.length !== offset - start || typeof part.text !== 'string' || part.text.length !== batch
        || !(part.ends instanceof Uint32Array) || part.ends.length !== part.length) return close();
    // [6, 3, 12] has the right final length but corrupts row lookup.
    for (let i = 0; i < part.length; i++) if (part.ends[i] !== expectedEnds[i]) return close();
    parts.push(part);
    if (offset < length) {
      try { sendPart(); } catch (error) { recordFallback('function-search:part', error); close(); }
      return;
    }
    const labels = mergeFunctionSubstrings(parts);
    if (labels?.length === length) snapshot.labels = labels;
    close();
  }

  timer = setTimeout(close, 30000); // clock-ok: release a stalled optional worker
  unsubscribe = store?.subscribe?.(() => { if (!current(snapshot, index)) close(); });
  signal?.addEventListener('abort', close, { once:true });
  void nextTurn().then(() => {
    if (building.get(app) !== job || !current(snapshot, index) || signal?.aborted) return close();
    worker = new Worker(new URL('./function-search-worker.js', import.meta.url), { type:'module' });
    worker.onmessage = receive;
    worker.onerror = event => {
      event.preventDefault?.();
      recordFallback('function-search:worker', event.error);
      close();
    };
    worker.onmessageerror = close;
    sendPart();
  }).catch(error => { recordFallback('function-search:startup', error); close(); });
}

/** Null means scan normally. An empty array is a completed label miss.
 * @returns {Uint32Array | null}
 */
export function functionSearchCandidates(index, q, signal = null) {
  if (signal?.aborted) throw new DOMException('Function search cancelled', 'AbortError');
  const built = snapshots.get(index);
  // A rename journal may advance the same index. Its changed rows are
  // rechecked by the caller, including those changed while batches were sent.
  if (!built?.labels || !current(built, index) || (built.symbols.gen ?? 0) !== (index.gen ?? 0)) return null;
  return functionSubstringCandidates(built.labels, q);
}
