// Lightweight invocation & fallback telemetry for C++/WASM modules.
const counts = Object.create(null);
const fallbacks = Object.create(null);
const trapObservers = new Map();
// REG-WASM-PRIVATE (tests/wasm-trap-recovery.test.mjs): scan-core
// reports a chunk trap again as program_scan:parallel_retry. Count the
// retry without broadcasting the original instance's trap a second time.
const handledTraps = new WeakSet();

// REG-WASM-RETIRED (tests/wasm-trap-recovery.test.mjs): a raw trap
// bypasses scratch cleanup. Retire both identities before invalidation so
// a held lease cannot read or grow the old memory after a replacement.
const retired = new WeakSet();
// REG-WASM-OWNER (tests/wasm-trap-recovery.test.mjs): an exports
// spread can still address the old memory after the original is retired.
export function isRetiredEngine(ex) {
  if (!ex) return false;
  if (retired.has(ex)) return true;
  // REG-EMU-SCRATCH-BOUNDS (tests/wasm-loader-dedup-and-async.test.mjs):
  // reject oversized input without invoking an injected memory getter.
  // WASM exports and their spread copies expose memory as an own value.
  return isRetiredWasmMemory(Object.getOwnPropertyDescriptor(ex, 'memory')?.value ?? ex);
}
// REG-WASM-VERIFIER-MEMORY (tests/audit-9993-batch-report.test.mjs):
// a fresh accessor wrapper has no own memory value. Once admitted, check
// its resolved memory directly, including legacy direct invalidations.
export function isRetiredWasmMemory(memory) {
  if (retired.has(memory)) return true;
  if (legacyMemories.has(memory) && legacyOwner()?.memory !== memory) {
    retired.add(memory);
    return true;
  }
  return false;
}
export function retireEngine(ex, resolvedMemory = undefined) {
  if (!ex || retired.has(ex)) return;
  const memory = resolvedMemory ?? ex.memory;
  retired.add(ex);
  if (memory && typeof memory === 'object') retired.add(memory);
  return memory;
}

// Minimal valid WASM module executing memory.copy 0 0 (0xfc 0x0a 0x00 0x00).
const BULK_MEMORY_PROBE_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00,
  0x03, 0x02, 0x01, 0x00,
  0x05, 0x03, 0x01, 0x00, 0x00,
  0x0a, 0x0e, 0x01, 0x0c, 0x00,
  0x41, 0x00, 0x41, 0x00, 0x41, 0x00,
  0xfc, 0x0a, 0x00, 0x00,
  0x0b,
]);

export function probeWasmBulkMemory() {
  if (typeof WebAssembly !== 'object' || WebAssembly === null || typeof WebAssembly.validate !== 'function') {
    throw new Error('WebAssembly validation unavailable');
  }
  const bulkMemorySupported = WebAssembly.validate(BULK_MEMORY_PROBE_BYTES);
  if (!bulkMemorySupported) throw new Error('WASM bulk memory unsupported');
  return bulkMemorySupported;
}

// REG-WASM-TRAP-UPPERCASE-REASON: `EMU_WASM_EXCEPTION`, `CFF_WASM_EXCEPTION`,
// `MBA_WASM_EXCEPTION` and `HEXSIG_WASM_EXCEPTION` have no `:` before `wasm_`,
// so a trap there kept the corrupt instance in use for every later caller.
// Test: tests/wasm-trap-recovery.test.mjs.
const WASM_TRAP_REASON_RE = /(?:[:_]wasm_(?:exception|error|throw)|:exception(?:_|$))/i;
let callTotal = 0;

// #10308 (wasm-memory-ceiling.test.mjs): da1c's actual module declares
// 179 pages; its pre-train counterpart declares 178. A grown buffer or an
// independently initialized private instance cannot describe the shared binary.
let layoutOwner = null;
let onlyRegisteredLayout = null;
let multipleLayouts = false;
export function registerEngineLayout(read) {
  if (onlyRegisteredLayout && onlyRegisteredLayout !== read) multipleLayouts = true;
  else onlyRegisteredLayout = read;
}
export function bindEngineLayoutOwner(read) { layoutOwner = read; }
export function currentEngineInitialMemoryBytes() {
  return (layoutOwner ?? (multipleLayouts ? null : onlyRegisteredLayout))?.() ?? null;
}

const LAYOUT_PREFIX_BYTES = 64 * 1024;
export function declaredEngineMemoryBytes(input) {
  let bytes;
  if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else if (ArrayBuffer.isView(input) && input.buffer instanceof ArrayBuffer) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else return null; // opaque module or concurrently mutable shared input
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 97 || bytes[2] !== 115 ||
      bytes[3] !== 109 || bytes[4] !== 1 || bytes[5] || bytes[6] || bytes[7]) return null;
  let i = 8;
  function u32(end) {
    let n = 0;
    for (let k = 0; k < 5 && i < end; k++) {
      const v = bytes[i++];
      if (k === 4 && v > 15) return -1;
      n += (v & 127) * 2 ** (7 * k);
      if (!(v & 128)) return n;
    }
    return -1;
  }
  const limit = Math.min(bytes.length, LAYOUT_PREFIX_BYTES);
  while (i < limit) {
    const id = bytes[i++], length = u32(limit), end = i + length;
    if (length < 0 || end > limit) return null;
    if (id === 2 && u32(end) !== 0) return null; // unified module has no imports
    if (id === 5) {
      if (u32(end) !== 1) return null;
      const flags = u32(end), min = u32(end);
      const max = flags === 1 ? u32(end) : 65536;
      if ((flags !== 0 && flags !== 1) || min < 0 || max < min || max > 65536 || i !== end) return null;
      return min * 65536;
    }
    i = end;
  }
  return null;
}

// Decode at most the small header window, never the multi-megabyte payload.
// The closure belongs to one immutable packaged artifact, including old loaders.
export function packagedEngineLayout(base64) {
  let cached;
  return () => {
    if (cached !== undefined) return cached;
    if (typeof base64 !== 'string' || !base64 || typeof atob !== 'function') return (cached = null);
    try {
      // Both tracked 178- and rebuilt 179-page modules carry the section
      // before 8 KiB; the second bounded probe handles larger type tables.
      for (const end of [8192, LAYOUT_PREFIX_BYTES]) {
        const chars = 4 * Math.ceil(end / 3);
        const text = atob(base64.slice(0, chars));
        cached = declaredEngineMemoryBytes(Uint8Array.from(text, c => c.charCodeAt(0)));
        if (cached !== null || chars >= base64.length) break;
      }
    } catch { cached = null; } // no verifiable package header
    return cached;
  };
}

// Read a bounded prefix alongside real streaming instantiation, without
// changing its Response, repeating the fetch or blocking engine publication.
export async function streamedEngineLayout(response) {
  if (typeof Response !== 'function' || !(response instanceof Response)) return null;
  let reader;
  try {
    if (!response.body) return null;
    reader = response.clone().body.getReader();
    const prefix = new Uint8Array(LAYOUT_PREFIX_BYTES);
    let used = 0, nextProbe = 128;
    while (used < prefix.length) {
      const { done, value } = await reader.read();
      if (done) return declaredEngineMemoryBytes(prefix.subarray(0, used));
      if (!value?.byteLength) return null;
      const portion = value.subarray(0, prefix.length - used);
      prefix.set(portion, used);
      used += portion.length;
      if (used >= nextProbe) {
        const result = declaredEngineMemoryBytes(prefix.subarray(0, used));
        if (result !== null) return result;
        nextProbe = Math.min(prefix.length, used * 2);
      }
    }
  } catch { return null; } // Metadata cannot change streaming success or failure.
  finally { if (reader) void Promise.resolve().then(() => reader.cancel()).catch(() => undefined); }
  return null;
}

export function registerWasmTrapObserver(fn, owner = null) {
  if (typeof fn === 'function') trapObservers.set(fn, owner);
}

// REG-WASM-OWNER (tests/wasm-trap-recovery.test.mjs): the pre-train
// loader registers its invalidator without an owner. Supply the same
// read-only cache lookup as the generated loader, without importing it
// from this leaf or instantiating an engine on a telemetry read.
let legacyOwner = null;
const legacyMemories = new WeakSet();
export function bindLegacyWasmOwner(invalidate, readOwner) {
  if (trapObservers.get(invalidate) !== null) return false;
  trapObservers.set(invalidate, readOwner);
  legacyOwner = readOwner;
  return true;
}
export function recordWasmCall(moduleName) {
  counts[moduleName] = (counts[moduleName] || 0) + 1;
  callTotal += 1;
}
/** Successful calls since load. Monotonic: resetting the counters keeps it. */
export function getWasmCallTotal() {
  // The pre-train invalidator reads the progress counter immediately
  // before dropping its cache. Remember the memory weakly. A counter
  // read alone is harmless: only loss of ownership fences later access.
  const ex = legacyOwner?.();
  if (ex && !retired.has(ex)) legacyMemories.add(ex.memory);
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
// REG-WASM-OWNER (tests/wasm-trap-recovery.test.mjs): the same error
// can reach a scanner, an outer bridge and a retry after replacement.
// Claim it before retiring anything or notifying a reentrant observer.
export function claimWasmTrap(error) {
  if (handledTraps.has(error) || !isWasmTrapError(error)) return false;
  handledTraps.add(error);
  return true;
}
export function recordFallback(reasonCode, errOrOpts = undefined) {
  const key = String(reasonCode || 'UNKNOWN');
  fallbacks[key] = (fallbacks[key] || 0) + 1;
  let shouldNotifyTrap;
  if (errOrOpts !== undefined && errOrOpts !== null) {
    if (typeof errOrOpts === 'object' && 'isWasmTrap' in errOrOpts) {
      shouldNotifyTrap = Boolean(errOrOpts.isWasmTrap);
    } else {
      shouldNotifyTrap = claimWasmTrap(errOrOpts);
    }
  } else {
    shouldNotifyTrap = WASM_TRAP_REASON_RE.test(key);
  }
  if (shouldNotifyTrap) {
    for (const [fn, owner] of trapObservers) {
      if (owner) {
        const current = owner();
        if (!current || (errOrOpts?.trapMemory && current.memory !== errOrOpts.trapMemory)) continue;
        retireEngine(current);
      }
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
 * `limit` names the engine limit that a function exceeded ('size' or 'memory').
 * @param {string} domain @param {string} operation @param {string | null} [limit]
 * @returns {never} */
export function autoWasmRequired(domain, operation, limit = null) {
  const message = domain === 'decompile' && operation === 'wasm_rejected'
    ? 'この関数は疑似Cに正しく直せませんでした（decompile:wasm_rejected）。アセンブリで確認してください。'
    : `自動解析用の WASM 処理を実行できませんでした（${domain}）。ページを再読み込みして再試行してください。`;
  throw Object.assign(new Error(message), {
    code: 'AUTO_WASM_REQUIRED', domain, operation, ...(limit ? { limit } : {}),
  });
}
