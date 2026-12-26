// @ts-check
import { isWasmTrapError, recordFallback } from './wasm-telemetry.js';

// REG-WASM-CLEANUP (wasm-loader-dedup-and-async.test.mjs): a JS copy
// error used to evict a healthy engine, while a reset trap was invisible.
// The loader already observes trap notifications. Remember the retired
// exports so finally blocks and multi-phase calls never re-enter them.
const retired = new WeakSet();
export function isRetiredEngine(ex) {
  return retired.has(ex);
}
export function recordBridgeFailure(ex, reason, error) {
  const isWasmTrap = isWasmTrapError(error);
  if (isWasmTrap) retired.add(ex);
  recordFallback(reason, { isWasmTrap });
}
export function resetScratchSafe(ex, domain) {
  if (retired.has(ex)) return false;
  try {
    ex.hex_engine_scratch_reset();
    return true;
  } catch (error) {
    recordBridgeFailure(ex, domain + ':scratch_reset', error);
    return false;
  }
}

// REG-SCANNER-SCRATCH-LIFECYCLE (wasm-loader-dedup-and-async.test.mjs):
// a scan trap previously ran a second reset on the trapped exports, and
// that reset's error hid the original. Retire before finally, preserve the
// primary error, and never publish a nominal result if teardown failed.
// Standalone implementations with no shared arena still need retirement
// for any trap, but have nothing to reset.
/**
 * @template T
 * @param {any} ex
 * @param {string} domain
 * @param {() => T} run
 * @param {string} [failureReason]
 * @returns {T}
 */
export function withScannerScratch(ex, domain, run, failureReason = domain + ':wasm_exception') {
  if (isRetiredEngine(ex)) throw new Error(domain + ':engine_retired');
  const hasScratch = typeof ex.hex_engine_scratch_alloc === 'function' &&
    typeof ex.hex_engine_scratch_reset === 'function';
  let prepared = false;
  let cleanupOk = true;
  let result;
  try {
    if (hasScratch) {
      ex.hex_engine_scratch_reset();
      prepared = true;
    }
    result = run();
  } catch (error) {
    recordBridgeFailure(ex, failureReason, error);
    throw error;
  } finally {
    if (prepared) cleanupOk = resetScratchSafe(ex, domain);
  }
  if (!cleanupOk) throw new Error(domain + ':scratch_reset_failed');
  return result;
}

/** @returns {never} */
export function autoWasmRequired(domain, operation) {
  throw Object.assign(new Error(`自動解析用の WASM 処理を実行できませんでした（${domain}）。ページを再読み込みして再試行してください。`), {
    code: 'AUTO_WASM_REQUIRED', domain, operation,
  });
}
