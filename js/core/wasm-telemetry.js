// Lightweight invocation & fallback telemetry for C++/WASM modules.
const counts = Object.create(null);
const fallbacks = Object.create(null);
const trapObservers = new Set();
// REG-WASM-PRIVATE (tests/wasm-trap-recovery.test.mjs): scan-core
// reports a chunk trap again as program_scan:parallel_retry. Count the
// retry without broadcasting the original instance's trap a second time.
const handledTraps = new WeakSet();

// REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs): a raw trap
// bypasses scratch cleanup. Retire both identities before invalidation so
// a held lease cannot read or grow the old memory after a replacement.
const retired = new WeakSet();
export function isRetiredEngine(ex) {
  return retired.has(ex);
}
export function retireEngine(ex) {
  if (!ex || retired.has(ex)) return;
  const memory = ex.memory;
  retired.add(ex);
  if (memory && typeof memory === 'object') retired.add(memory);
  return memory;
}

// REG-WASM-TRAP-UPPERCASE-REASON: `EMU_WASM_EXCEPTION`, `CFF_WASM_EXCEPTION`,
// `MBA_WASM_EXCEPTION` and `HEXSIG_WASM_EXCEPTION` have no `:` before `wasm_`,
// so a trap there kept the corrupt instance in use for every later caller.
// Test: tests/wasm-trap-recovery.test.mjs.
const WASM_TRAP_REASON_RE = /(?:[:_]wasm_(?:exception|error|throw)|:exception(?:_|$))/i;
let callTotal = 0;

export function registerWasmTrapObserver(fn) {
  if (typeof fn === 'function') trapObservers.add(fn);
}
export function recordWasmCall(moduleName) {
  counts[moduleName] = (counts[moduleName] || 0) + 1;
  callTotal += 1;
}
/** Successful calls since load. Monotonic: resetting the counters keeps it. */
export function getWasmCallTotal() {
  return callTotal;
}
export function getWasmCallCount(moduleName) {
  return counts[moduleName] || 0;
}
export function getWasmCallCounts() {
  return { ...counts };
}
/**
 * True when `err` may have unwound WASM frames part-way, leaving the instance
 * corrupt. REG-WASM-TRAP-STACK-OVERFLOW: engines report stack exhaustion inside
 * WASM as RangeError (V8, JavaScriptCore) or InternalError (SpiderMonkey), not
 * as RuntimeError. The module's shadow-stack pointer is never restored then, so
 * the instance must be dropped just the same.
 * Test: tests/wasm-trap-recovery.test.mjs.
 */
export function isWasmTrapError(err) {
  if (typeof WebAssembly === 'object' && WebAssembly !== null
    && typeof WebAssembly.RuntimeError === 'function'
    && err instanceof WebAssembly.RuntimeError) return true;
  return /^(?:RangeError|InternalError)$/.test(String(err?.name))
    && /call stack|recursion/i.test(String(err?.message));
}
export function recordFallback(reasonCode, errOrOpts = undefined) {
  const key = String(reasonCode || 'UNKNOWN');
  fallbacks[key] = (fallbacks[key] || 0) + 1;
  let shouldNotifyTrap;
  if (errOrOpts !== undefined && errOrOpts !== null) {
    if (typeof errOrOpts === 'object' && 'isWasmTrap' in errOrOpts) {
      if (errOrOpts.trapError && typeof errOrOpts.trapError === 'object') handledTraps.add(errOrOpts.trapError);
      shouldNotifyTrap = Boolean(errOrOpts.isWasmTrap);
    } else {
      shouldNotifyTrap = !handledTraps.has(errOrOpts) && isWasmTrapError(errOrOpts);
    }
  } else {
    shouldNotifyTrap = WASM_TRAP_REASON_RE.test(key);
  }
  if (shouldNotifyTrap) {
    for (const fn of trapObservers) {
      try { fn(key, errOrOpts?.trapMemory); } catch { /* ignore observer errors */ }
    }
  }
}
export function getFallbackCount(reasonCode) {
  return fallbacks[reasonCode] || 0;
}
export function getFallbackCounts() {
  return { ...fallbacks };
}
export function resetAllTelemetry() {
  for (const k of Object.keys(counts)) delete counts[k];
  for (const k of Object.keys(fallbacks)) delete fallbacks[k];
}
export function resetWasmCallCounts() {
  resetAllTelemetry();
}

/** An automatic step that the engine could not run. It has no JavaScript twin.
 * @returns {never} */
export function autoWasmRequired(domain, operation) {
  const message = domain === 'decompile' && operation === 'wasm_rejected'
    ? 'この関数は疑似Cに正しく直せませんでした（decompile:wasm_rejected）。アセンブリで確認してください。'
    : `自動解析用の WASM 処理を実行できませんでした（${domain}）。ページを再読み込みして再試行してください。`;
  throw Object.assign(new Error(message), {
    code: 'AUTO_WASM_REQUIRED', domain, operation,
  });
}
