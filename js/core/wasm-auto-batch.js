// @ts-check
import { getHexEngineExports } from './hex-engine-wasm.js';
import { getEngineMode, recordFallback, recordWasmCall } from './hex-engine-bridge.js';
import { isRetiredEngine, recordBridgeFailure, resetScratchSafe } from './wasm-scratch.js';

// Borrow one contiguous scratch block per synchronous batch. Callers must
// snapshot caller-owned data before entry, run no callbacks while borrowing
// memory, and return copied results (null on rejection), never scratch views.
export function runAutoBatch(domain, name, size, call) {
  if (getEngineMode() === 'js') return null;
  if (!Number.isSafeInteger(size) || size <= 0 || size > 0xffffffff) {
    recordFallback(domain + ':invalid_size');
    return null;
  }
  let ex, ptr, result;
  try {
    ex = getHexEngineExports();
    if (!ex || isRetiredEngine(ex) || typeof ex[name] !== 'function' ||
        typeof ex.hex_engine_scratch_alloc !== 'function' || typeof ex.hex_engine_scratch_reset !== 'function') {
      recordFallback(domain + ':unavailable');
      return null;
    }
    ptr = ex.hex_engine_scratch_alloc(size) >>> 0;
    if (!ptr || ptr + size > ex.memory.buffer.byteLength) {
      recordFallback(domain + ':scratch_limit');
      return null;
    }
    result = call(ex[name], ex.memory.buffer, ptr);
    if (result == null) recordFallback(domain + ':invalid_result');
  } catch (error) {
    if (!ex) recordFallback(domain + ':init_exception', error);
    else recordBridgeFailure(ex, domain + ':exception', error);
    return null;
  } finally {
    if (ptr && !resetScratchSafe(ex, domain)) result = null;
  }
  if (result != null) recordWasmCall(domain);
  return result;
}

// Automatic analysis must never switch engines partway through a report.
export function requireAutoBatch(domain, name, size, call) {
  const result = runAutoBatch(domain, name, size, call);
  if (result != null) return result;
  return autoWasmRequired(domain, name);
}

/** @returns {never} */
export function autoWasmRequired(domain, operation) {
  throw Object.assign(new Error(`自動解析に必要な WASM 処理を実行できません（${domain}）`), {
    code: 'AUTO_WASM_REQUIRED', domain, operation,
  });
}
