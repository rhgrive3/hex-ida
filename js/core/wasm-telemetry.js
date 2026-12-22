// Lightweight invocation & fallback telemetry for C++/WASM modules.
const counts = Object.create(null);
const fallbacks = Object.create(null);
const trapObservers = new Set();
const WASM_TRAP_REASON_RE = /(?::wasm_(?:exception|error|throw)|:exception(?:_|$))/i;

export function registerWasmTrapObserver(fn) {
  if (typeof fn === 'function') trapObservers.add(fn);
}
export function recordWasmCall(moduleName) {
  counts[moduleName] = (counts[moduleName] || 0) + 1;
}
export function getWasmCallCount(moduleName) {
  return counts[moduleName] || 0;
}
export function getWasmCallCounts() {
  return { ...counts };
}
export function isWasmRuntimeError(err) {
  return typeof WebAssembly === 'object' && WebAssembly !== null
    && typeof WebAssembly.RuntimeError === 'function'
    && err instanceof WebAssembly.RuntimeError;
}
export function recordFallback(reasonCode, errOrOpts = undefined) {
  const key = String(reasonCode || 'UNKNOWN');
  fallbacks[key] = (fallbacks[key] || 0) + 1;
  let shouldNotifyTrap;
  if (errOrOpts !== undefined && errOrOpts !== null) {
    if (typeof errOrOpts === 'object' && 'isWasmTrap' in errOrOpts) {
      shouldNotifyTrap = Boolean(errOrOpts.isWasmTrap);
    } else {
      shouldNotifyTrap = isWasmRuntimeError(errOrOpts);
    }
  } else {
    shouldNotifyTrap = WASM_TRAP_REASON_RE.test(key);
  }
  if (shouldNotifyTrap) {
    for (const fn of trapObservers) {
      try { fn(key); } catch { /* ignore observer errors */ }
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
