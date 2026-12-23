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
