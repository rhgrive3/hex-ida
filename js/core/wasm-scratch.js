// @ts-check
import * as engineLayoutApi from './hex-engine-wasm.js';
import { HEX_ENGINE_WASM_BASE64, getHexEngineExports, getHexEngineStatus, getHexEngineWasmModule, initHexEngineWasmAsync, invalidateHexEngineInstanceOnTrap } from './hex-engine-wasm.js';
import { autoWasmRequired, bindEngineLayoutOwner, packagedEngineLayout, bindLegacyWasmOwner, claimWasmTrap, isRetiredEngine, recordFallback, retireEngine } from './wasm-telemetry.js';

export { autoWasmRequired, isRetiredEngine, retireEngine };

// Only the canonical shared bridge binds the profile; private engines or a
// second loader cannot replace its identity. Pre-train loaders only prove the
// immutable inline bytes; never infer an active foreign module from a URL,
// a changed injection, or the current post-growth length of a memory.
const oldPackagedLayout = packagedEngineLayout(HEX_ENGINE_WASM_BASE64);
bindEngineLayoutOwner(() => {
  const read = Reflect.get(engineLayoutApi, 'getHexEngineInitialMemoryBytes');
  if (typeof read === 'function') return read();
  if (getHexEngineWasmModule()) return getHexEngineStatus().source === 'inline-base64' ? oldPackagedLayout() : null;
  if (typeof WebAssembly === 'object' && typeof WebAssembly.Module === 'function' &&
      Reflect.get(globalThis, '__HEX_ENGINE_WASM_MODULE__') instanceof WebAssembly.Module) return null;
  return Reflect.get(globalThis, '__HEX_ENGINE_WASM_BYTES__') == null ? oldPackagedLayout() : null;
});

// REG-WASM-OWNER (tests/wasm-trap-recovery.test.mjs): the pre-train
// loader publishes module and exports together. Never call the resolving
// getter when the cache is empty, including after direct invalidation.
function sharedOwner() {
  if (!getHexEngineWasmModule()) return null;
  return getHexEngineExports({ _engine: 'wasm' }) || null;
}
export const legacyWasmLoader = bindLegacyWasmOwner(invalidateHexEngineInstanceOnTrap, sharedOwner);

// REG-WASM-STREAM-JOIN (tests/wasm-loader-dedup-and-async.test.mjs):
// Swift and HexSig must join a pending bridge preload instead of compiling
// malformed embedded bytes. Standalone scans can use the loader directly.
// Register here to keep the bridge's re-exports free of circular imports.
let initializeEngine = initHexEngineWasmAsync;
export function registerBridgeInitializer(initialize) {
  initializeEngine = initialize;
}
export async function ensureSharedEngineReady(domain) {
  try {
    const ex = await initializeEngine();
    return !!ex && !isRetiredEngine(ex);
  } catch (error) {
    recordFallback(domain + ':init_failed', { isWasmTrap: false });
    return false;
  }
}

// REG-WASM-PRIVATE (tests/wasm-trap-recovery.test.mjs): a foreground
// scan or owner query has separate memory. Mark it before init so traps
// during setup, calls and cleanup cannot evict the parked shared scan.
const privateEngines = new WeakSet();
const privateMemories = new WeakSet();
export function isUnifiedEngineMemory(memory) {
  return privateMemories.has(memory) || sharedOwner()?.memory === memory;
}
export function createPrivateEngine(module) {
  const ex = /** @type {any} */ (new WebAssembly.Instance(module).exports);
  privateEngines.add(ex);
  const memory = Object.getOwnPropertyDescriptor(ex, 'memory')?.value;
  if (memory && typeof memory === 'object') privateMemories.add(memory);
  return ex;
}

// REG-WASM-CLEANUP (wasm-loader-dedup-and-async.test.mjs): a JS copy
// error used to evict a healthy engine, while a reset trap was invisible.
// The loader already observes trap notifications. Remember the retired
// exports so finally blocks and multi-phase calls never re-enter them.
export function recordBridgeFailure(ex, reason, error, resolvedMemory = undefined) {
  // A constructor can trap before exports exist. Likewise, a duplicate
  // report for retired exports must never evict their replacement.
  const trapped = claimWasmTrap(error) && !!ex && !isRetiredEngine(ex);
  // REG-WASM-VERIFIER-MEMORY (tests/audit-9993-batch-report.test.mjs):
  // an ABI trap must retire the checked memory without a second getter call.
  const trapMemory = trapped ? retireEngine(ex, resolvedMemory) : null;
  recordFallback(reason, { isWasmTrap: !!trapMemory && !privateEngines.has(ex), trapMemory });
}
export function resetScratchSafe(ex, domain) {
  if (isRetiredEngine(ex)) return false;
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
