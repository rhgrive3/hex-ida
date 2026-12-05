/**
 * Live Propagation controller for Hex-IDA.
 *
 * Coalesces symbol rename, user type/prototype change, bulk import, and session
 * restoration notifications within a short debounce window, invalidates the
 * target function plus its 1-hop callers in the analysis/decompile caches,
 * invalidates scoped analysis strictly once per flush cycle, and dispatches a
 * single `hex:analysis-propagated` event so active views refresh without
 * duplicate redraws.
 */

import { recordFallback } from '../core/wasm-telemetry.js';

export function normalizePropagationAddr(raw) {
  if (typeof raw === 'bigint') return raw >= 0n ? raw : null;
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = BigInt(trimmed);
      return parsed >= 0n ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function createLivePropagationController({
  getCallers = null,
  invalidateDecompileCache = null,
  invalidateScoped = null,
  clearAllCaches = null,
  dispatchEvent = null,
  onFlushed = null,
  debounceMs = 40,
  maxAffectedCallers = 256,
} = {}) {
  const delayMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? Math.floor(debounceMs) : 40;
  const callerLimit = Number.isSafeInteger(maxAffectedCallers) && maxAffectedCallers >= 0
    ? maxAffectedCallers
    : 256;

  let epoch = 0;
  let timer = null;
  let disposed = false;
  let pendingBulk = false;
  let pendingKind = null;
  const pendingAddrs = new Set();

  const emitEvent = (detail) => {
    const event = typeof CustomEvent === 'function'
      ? new CustomEvent('hex:analysis-propagated', { detail })
      : { type: 'hex:analysis-propagated', detail };
    if (typeof dispatchEvent === 'function') {
      dispatchEvent(event);
    } else if (typeof globalThis.document?.dispatchEvent === 'function') {
      globalThis.document.dispatchEvent(event);
    }
  };

  const clearTimer = () => {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const flush = () => {
    clearTimer();
    if (disposed) return null;
    if (!pendingBulk && pendingAddrs.size === 0) return null;

    const isBulk = pendingBulk;
    const kind = isBulk
      ? (pendingKind === 'session' ? 'session' : 'bulk')
      : (pendingKind || 'rename');
    const targets = Array.from(pendingAddrs);

    pendingBulk = false;
    pendingKind = null;
    pendingAddrs.clear();

    epoch += 1;
    try { onFlushed?.(epoch); } catch { recordFallback('live-propagation:catch_L86'); /* listener failure must not abort propagation */ }

    if (isBulk) {
      try { clearAllCaches?.(); } catch { recordFallback('live-propagation:catch_L89'); /* best effort */ }
      try { invalidateScoped?.(); } catch { recordFallback('live-propagation:catch_L90'); /* best effort */ }
      const detail = {
        kind,
        targetAddr: null,
        affectedAddrs: [],
        bulk: true,
        epoch,
      };
      emitEvent(detail);
      return detail;
    }

    const affected = new Set();
    for (const targetAddr of targets) {
      affected.add(targetAddr);
      if (typeof getCallers === 'function' && callerLimit > 0) {
        try {
          const callers = getCallers(targetAddr, callerLimit);
          if (callers && typeof callers[Symbol.iterator] === 'function') {
            let added = 0;
            for (const rawCaller of callers) {
              if (added >= callerLimit) break;
              const callerAddr = normalizePropagationAddr(rawCaller);
              if (callerAddr == null || callerAddr === targetAddr) continue;
              if (!affected.has(callerAddr)) {
                affected.add(callerAddr);
                added += 1;
              }
            }
          }
        } catch { recordFallback('live-propagation:catch_L120');
          /* continue propagating targetAddr even when caller lookup fails */
        }
      }
    }

    const affectedAddrs = Array.from(affected);
    for (const va of affectedAddrs) {
      try { invalidateDecompileCache?.(va); } catch { recordFallback('live-propagation:catch_L128'); /* best effort */ }
    }
    try { invalidateScoped?.(); } catch { recordFallback('live-propagation:catch_L130'); /* best effort */ }

    const detail = {
      kind,
      targetAddr: targets.length === 1 ? targets[0] : null,
      affectedAddrs,
      bulk: false,
      epoch,
    };
    emitEvent(detail);
    return detail;
  };

  const scheduleFlush = () => {
    if (disposed) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, delayMs);
    if (typeof timer?.unref === 'function') timer.unref();
  };

  const notifySymbolRenamed = (detail = {}) => {
    if (disposed) return;
    if (detail?.bulk) {
      pendingBulk = true;
      if (pendingKind !== 'session') pendingKind = 'bulk';
      scheduleFlush();
      return;
    }
    const va = normalizePropagationAddr(detail?.addr);
    if (va == null) return;
    pendingAddrs.add(va);
    if (!pendingKind) pendingKind = 'rename';
    scheduleFlush();
  };

  const notifyTypeChanged = (detail = {}) => {
    if (disposed) return;
    if (detail?.bulk) {
      pendingBulk = true;
      if (pendingKind !== 'session') pendingKind = 'bulk';
      scheduleFlush();
      return;
    }
    const va = normalizePropagationAddr(detail?.addr);
    if (va == null) return;
    pendingAddrs.add(va);
    if (!pendingKind) pendingKind = 'type';
    scheduleFlush();
  };

  const notifySessionRestored = () => {
    if (disposed) return;
    pendingBulk = true;
    pendingKind = 'session';
    scheduleFlush();
  };

  const notifyBulk = (kind = 'bulk') => {
    if (disposed) return;
    pendingBulk = true;
    pendingKind = kind === 'session' ? 'session' : 'bulk';
    scheduleFlush();
  };

  const dispose = () => {
    disposed = true;
    clearTimer();
    pendingBulk = false;
    pendingKind = null;
    pendingAddrs.clear();
  };

  return {
    notifySymbolRenamed,
    notifyTypeChanged,
    notifySessionRestored,
    notifyBulk,
    flush,
    getEpoch: () => epoch,
    dispose,
  };
}
