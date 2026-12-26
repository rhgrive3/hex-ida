/**
 * Dedicated ESM Worker for Pinpoint function IR / semantic analysis offload.
 *
 * Receives pre-fetched instruction chunks (or raw row arrays) with native
 * BigInt addresses over structured clone, runs `analyzeFunction` off the main
 * thread, strips the non-cloneable `model.blockOfRow` closure, and posts back
 * `{ id, ok: true, result }` or `{ id, ok: false, error }`.
 *
 * Because the host owns the per-function timeout and AbortSignal, runaway
 * synchronous IR / constant-propagation work can be hard-killed via
 * `worker.terminate()` without blocking the main thread.
 */

import { verifyAutoRows } from './auto-verify-wasm.js';

// Automatic jobs execute only the WASM verifier. Avoid loading the manual
// IR graph on this path, but keep its startup outside manual job budgets.
let manualModules;
function manualAnalysis() {
  return manualModules ??= Promise.all([
    import('../analyze.js'), import('../core/identity/index.js'), import('../dataflow.js'), import('../scan-planner.js'),
  ]);
}

export const WORKER_SEMANTIC_IR_MAX_INSNS = 160;

function precomputeLightweightDataflow(model, identity, dataflow) {
  const { withLightweightIdentity } = identity;
  const { constantComparisons, constantComparisonsLegacy, dataflowEngine,
    findValueUpdates, findValueUpdatesLegacy, stripHeavyIrRefs } = dataflow;
  if (!model || typeof model !== 'object') return null;
  const insnCount = Array.isArray(model.instructions) ? model.instructions.length : 0;
  if (insnCount > WORKER_SEMANTIC_IR_MAX_INSNS) {
    const rawUpdates = findValueUpdatesLegacy(model, { includeGlobals: true });
    const precomputedUpdates = Array.isArray(rawUpdates) ? rawUpdates.map(stripHeavyIrRefs) : [];
    const rawConstants = constantComparisonsLegacy(model);
    const precomputedConstants = Array.isArray(rawConstants) ? rawConstants : [];
    return {
      _precomputedEngine: 'legacy-fallback',
      _precomputedUpdates: precomputedUpdates,
      _precomputedConstants: precomputedConstants,
    };
  }
  return withLightweightIdentity(() => {
    const engine = dataflowEngine(model);
    const rawUpdates = findValueUpdates(model, { includeGlobals: true });
    const precomputedUpdates = Array.isArray(rawUpdates) ? rawUpdates.map(stripHeavyIrRefs) : [];
    const rawConstants = constantComparisons(model, { allowUnscopedPropagated: true });
    const precomputedConstants = Array.isArray(rawConstants) ? rawConstants : [];
    return {
      _precomputedEngine: engine,
      _precomputedUpdates: precomputedUpdates,
      _precomputedConstants: precomputedConstants,
    };
  });
}

function stripNonCloneableModelFields(res, precomputed = null) {
  if (!res || typeof res !== 'object') return res;
  const model = res.model;
  if (!model || typeof model !== 'object') return res;
  const { blockOfRow: _blockOfRow, ...cloneableModel } = model;
  if (precomputed) {
    cloneableModel._precomputedEngine = precomputed._precomputedEngine;
    cloneableModel._precomputedUpdates = precomputed._precomputedUpdates;
    cloneableModel._precomputedConstants = precomputed._precomputedConstants;
  }
  return { ...res, model: cloneableModel };
}

function buildWorkerBackendAndRange(addr, rows, chunkRows) {
  if (Array.isArray(rows)) {
    const startAddr = BigInt(addr ?? 0n);
    const total = rows.length;
    const chunkMap = new Map();
    for (let i = 0; i < total; i += chunkRows) {
      const c = Math.floor(i / chunkRows);
      const slice = rows.slice(i, i + chunkRows);
      const mn = slice.map((r) => String(r?.mn ?? r?.mnemonic ?? ''));
      const ops = slice.map((r) => String(r?.ops ?? r?.operands ?? ''));
      // REG-PINPOINT-MISSING-WORD (tests/wasm-identity-stream.test.mjs):
      // a zero-filled slot decodes as UDF #0 and suppresses text-only
      // LDR/ADD/STR updates. Keep absent bytes distinct from a real zero.
      const bytes = new Array(slice.length * 4).fill(null);
      for (let j = 0; j < slice.length; j++) {
        const b = slice[j]?.bytes;
        if (b && b.length >= 4) {
          bytes[j * 4] = b[0];
          bytes[j * 4 + 1] = b[1];
          bytes[j * 4 + 2] = b[2];
          bytes[j * 4 + 3] = b[3];
        } else if (typeof slice[j]?.word === 'number') {
          const w = slice[j].word >>> 0;
          bytes[j * 4] = w & 0xff;
          bytes[j * 4 + 1] = (w >>> 8) & 0xff;
          bytes[j * 4 + 2] = (w >>> 16) & 0xff;
          bytes[j * 4 + 3] = (w >>> 24) & 0xff;
        }
      }
      chunkMap.set(c, { mn, ops, bytes });
    }
    const region = { id: 'pinpoint-worker', vmAddr: startAddr, size: BigInt(total * 4) };
    const backend = {
      async fetchChunk(_regionId, c) {
        return chunkMap.get(c) || { mn: [], ops: [], bytes: null };
      },
    };
    return { backend, region, startRow: 0, endRow: total - 1, symbols: null };
  }

  if (!rows || typeof rows !== 'object' || !rows.region) {
    throw new Error('pinpoint-worker-invalid-rows');
  }

  const chunkMap = new Map(Array.isArray(rows.chunks) ? rows.chunks : []);
  const backend = {
    async fetchChunk(_regionId, c) {
      return chunkMap.get(c) || { mn: [], ops: [], bytes: null };
    },
  };

  let symbols = null;
  if (rows.symbols && typeof rows.symbols === 'object') {
    const nameMap = new Map(Array.isArray(rows.symbols.names) ? rows.symbols.names : []);
    const labelMap = new Map(Array.isArray(rows.symbols.labels) ? rows.symbols.labels : []);
    symbols = {
      gen: rows.symbols.gen ?? 0,
      nameAt: (a) => nameMap.get(a) || null,
      label: (a) => labelMap.get(a) || null,
    };
  }

  return {
    backend,
    region: rows.region,
    startRow: Number(rows.startRow),
    endRow: Number(rows.endRow),
    symbols,
  };
}

export async function handlePinpointWorkerMessage(payload) {
  const { id, addr, rows, options } = payload || {};
  try {
    if (options?.autoVerify === true) {
      // #8712: adding a shared module to backend.js pushed the startup
      // graph to 200. Only legacy chunk jobs need the shared scan layout.
      const chunkRows = !Array.isArray(rows) && rows?.chunks != null
        ? (await import('../scan-planner.js')).CHUNK_ROWS : undefined;
      return { id, ok: true, result: verifyAutoRows(addr, rows, chunkRows) };
    }
    const [{ analyzeFunction }, identity, dataflow, { CHUNK_ROWS }] = await manualAnalysis();
    const { backend, region, startRow, endRow, symbols } = buildWorkerBackendAndRange(addr, rows, CHUNK_ROWS);
    const analyzeOpts = { ...(options && typeof options === 'object' ? options : {}), texts: false };
    const rawResult = await analyzeFunction(backend, region, startRow, endRow, symbols, null, analyzeOpts);
    let precomputed = null;
    if (rawResult?.model && typeof rawResult.model === 'object') {
      try { precomputed = precomputeLightweightDataflow(rawResult.model, identity, dataflow); } catch { precomputed = null; }
    }
    const result = stripNonCloneableModelFields(rawResult, precomputed);
    return { id, ok: true, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err ?? 'Pinpoint worker analysis failed');
    if (options?.autoVerify === true) return { id, ok:false, error:message,
      code:err?.code || 'AUTO_WASM_REQUIRED', domain:err?.domain || 'auto_verify', operation:err?.operation };
    return { id, ok: false, error: message };
  }
}

if (typeof self !== 'undefined' && typeof self.document === 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = async (event) => {
    const response = await handlePinpointWorkerMessage(event?.data);
    try {
      const model = event?.data?.options?.autoVerify === true && response.ok && response.result.model;
      // These arrays belong to this one response. No backend or scratch view
      // is ever detached, and none of the manual model buffers is transferred.
      if (model) self.postMessage(response, [model.rawBytes.buffer, model._autoFields.buffer, model._autoMasks.buffer]);
      else self.postMessage(response);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err ?? 'Failed to post pinpoint worker response');
      const rawId = response?.id ?? event?.data?.id;
      const safeId = (typeof rawId === 'string' || typeof rawId === 'number') ? rawId : undefined;
      self.postMessage({ id: safeId, ok: false, error: message });
    }
  };
  const ready = () => self.postMessage({ type: 'pinpoint-ready' });
  if (self.name === 'hex-pinpoint-auto') ready();
  else manualAnalysis().then(ready, error => setTimeout(() => { throw error; }, 0));
}
