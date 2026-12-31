import {
  analyzeDecodedSemanticFunction as analyzeSharedSemanticFunction,
  partitionDecodedFunction,
  semanticAbiAdapter,
} from '../../../analysis/semantic-function.js';
import { X86_SEMANTIC_FUNCTION_ANALYSIS_VERSION } from './semantic-function-contract.js';
import { hasReceiverRevalidatedX86Row } from './runtime-provenance.js';

let decoderRevalidationWorker = null;
let decoderRevalidationSequence = 1;
let decoderRevalidationGeneration = 1;
const decoderRevalidationPending = new Map();

function isDedicatedWorkerRealm() {
  return typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope;
}

export function x86SemanticFunctionRequiresDecoderRevalidation(input = {}) {
  if (String(input.architecture ?? 'x86_64') !== 'x86_64') return false;
  const rows = input.instructions;
  if (!Array.isArray(rows) || rows.length === 0) return true;
  return !rows.every((row) => hasReceiverRevalidatedX86Row(row));
}

function revalidationAbortError(reason) {
  if (reason instanceof Error) return reason;
  const error = new Error('x86-semantic-function-decoder-revalidation-cancelled');
  error.name = 'AbortError';
  return error;
}

// REG-WORKER-DETACH (tests/audit-9993-backend.test.mjs): a crash
// with two pending revalidations must release both signals and handlers.
// Memory pressure can retire only an idle worker.
function retireDecoderRevalidation(error = null) {
  const worker = decoderRevalidationWorker;
  decoderRevalidationWorker = null;
  decoderRevalidationGeneration += 1;
  worker.onmessage = worker.onerror = worker.onmessageerror = null;
  for (const pending of decoderRevalidationPending.values()) pending.reject(error);
  decoderRevalidationPending.clear();
  try { worker.terminate?.(); }
  catch (failure) { console.warn('[x86] decoder termination failed', failure); }
}

export function releaseDecoderRevalidationWorker() {
  if (!decoderRevalidationWorker || decoderRevalidationPending.size > 0) return false;
  retireDecoderRevalidation();
  return true;
}

function resolveConfiguredWorkerURL(configured) {
  if (typeof configured !== 'string' || !configured) {
    return new URL('./semantic-revalidation-worker.js', import.meta.url);
  }
  const baseHref = typeof globalThis.location?.href === 'string' ? globalThis.location.href : import.meta.url;
  let parsed;
  try {
    parsed = new URL(configured, baseHref);
  } catch {
    throw new Error('x86-semantic-function-decoder-revalidation-invalid-worker-url');
  }
  if (parsed.protocol === 'blob:') return configured;
  const expectedOrigin = typeof globalThis.location?.origin === 'string' && globalThis.location.origin !== 'null'
    ? globalThis.location.origin
    : new URL(import.meta.url).origin;
  if (parsed.origin !== expectedOrigin) {
    throw new Error('x86-semantic-function-decoder-revalidation-cross-origin-worker-url');
  }
  return parsed;
}

function decoderWorker() {
  if (decoderRevalidationWorker) return decoderRevalidationWorker;
  if (typeof Worker !== 'function') throw new Error('x86-semantic-function-decoder-revalidation-unavailable');
  const configured = globalThis.__HEX_X86_SEMANTIC_REVALIDATION_WORKER_URL__;
  const workerURL = resolveConfiguredWorkerURL(configured);
  const worker = new Worker(workerURL);
  const workerGeneration = decoderRevalidationGeneration;
  worker.onmessage = (event) => {
    if (decoderRevalidationWorker !== worker || workerGeneration !== decoderRevalidationGeneration) return;
    const message = event.data;
    const pending = decoderRevalidationPending.get(message?.id);
    if (!pending) return;
    if (pending.generation !== decoderRevalidationGeneration
        || (message?.generation != null && message.generation !== pending.generation)) {
      return;
    }
    decoderRevalidationPending.delete(message.id);
    if (message.ok === true) pending.resolve(message.result);
    else pending.reject(new Error(message?.error || 'x86-semantic-function-decoder-revalidation-failed'));
  };
  const failed = (event) => {
    if (decoderRevalidationWorker !== worker) return;
    retireDecoderRevalidation(
      event?.error instanceof Error ? event.error : new Error(event?.message || 'x86-semantic-function-decoder-revalidation-worker-failed'),
    );
  };
  worker.onerror = failed;
  worker.onmessageerror = failed;
  decoderRevalidationWorker = worker;
  return worker;
}

function analyzeViaDecoderRevalidation(input, options = {}) {
  const signal = options.signal ?? null;
  if (signal?.aborted) return Promise.reject(revalidationAbortError(signal.reason));
  let worker;
  try {
    worker = decoderWorker();
  } catch (error) {
    return Promise.reject(error);
  }
  const id = decoderRevalidationSequence++;
  const generation = decoderRevalidationGeneration;
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener?.('abort', abort);
    const settle = (fn) => (value) => { cleanup(); fn(value); };
    const abort = () => {
      if (!decoderRevalidationPending.delete(id)) return;
      try { worker.postMessage({ t:'cancel', id, generation }); } catch { /* local rejection is authoritative */ }
      cleanup();
      reject(revalidationAbortError(signal?.reason));
    };
    decoderRevalidationPending.set(id, { generation, resolve:settle(resolve), reject:settle(reject) });
    signal?.addEventListener?.('abort', abort, { once:true });
    if (signal?.aborted) {
      abort();
      return;
    }
    try {
      worker.postMessage({ t:'semanticFunction', id, generation, input, priority:'current' });
    } catch (error) {
      decoderRevalidationPending.delete(id);
      cleanup();
      reject(error);
    }
  });
}

/**
 * x86-64 entry point for the shared semantic-function route.
 *
 * Phase 5 introduced this module as the only caller of the shared pipeline.
 * Phase 6 moved the driver itself to js/analysis/semantic-function.js so that
 * RISC-V64 travels the identical code, and this file remains the stable x86
 * seam: it supplies x86 defaults and, in the platform Worker realm, restores
 * decoder authority by independently re-decoding transported rows before the
 * shared pipeline can mint exact MachineEffects.
 */
export { X86_SEMANTIC_FUNCTION_ANALYSIS_VERSION as SEMANTIC_FUNCTION_ANALYSIS_VERSION };
export { partitionDecodedFunction, semanticAbiAdapter };

export function analyzeDecodedSemanticFunction(input = {}, options = {}) {
  const normalized = {
    ...input,
    architecture: input.architecture ?? 'x86_64',
    analysisVersion: input.analysisVersion ?? X86_SEMANTIC_FUNCTION_ANALYSIS_VERSION,
  };
  if (String(normalized.architecture) === 'x86_64'
      && isDedicatedWorkerRealm()
      && x86SemanticFunctionRequiresDecoderRevalidation(normalized)) {
    return analyzeViaDecoderRevalidation(normalized, options);
  }
  return analyzeSharedSemanticFunction(normalized, options);
}
