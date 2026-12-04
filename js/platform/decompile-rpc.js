// @ts-check
/**
 * WO-4 Stage B (L6): Off-main-thread decompile RPC adapter with AbortSignal
 * and limitation metadata (`engine`, `fallbackReason`, `loss_flags`, `partial`, `reasons`).
 */
import { AbortError } from './work-budget.js';
import {
  getSharedEngineClient,
  isInEngineWorker,
  isMainThreadWasmGuardEnabled,
} from './engine-worker-client.js';
import { decompile as syncDecompile } from '../decompile.js';

export function extractDecompileLimitationMeta(result, extraReasons = []) {
  const reasons = Array.isArray(extraReasons) ? extraReasons.slice() : [];
  if (result && typeof result === 'object') {
    if (Array.isArray(result.reasons)) {
      for (const r of result.reasons) reasons.push(r);
    }
    if (result.engine === 'js' && result.fallbackReason) {
      if (!reasons.some((r) => r?.feature === 'decompile' && r?.reason === result.fallbackReason)) {
        reasons.push({
          feature: 'decompile',
          reason: String(result.fallbackReason),
          engine: 'js',
        });
      }
    }
  }
  const lossFlags = Number(result?.loss_flags ?? result?.lossFlags ?? 0) || 0;
  const partial = Boolean(
    result?.partial === true
    || result?.completeness === 'partial'
    || lossFlags !== 0
    || reasons.some((r) => r?.reason === 'budget_exhausted')
  );
  return {
    engine: result?.engine ?? null,
    fallbackReason: result?.fallbackReason ?? null,
    loss_flags: lossFlags,
    partial,
    reasons,
  };
}

function toSerializableDecompileOpts(opts = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(opts || {})) {
    if (typeof v === 'function') continue;
    if (k === 'signal' || k === 'budget' || k === 'client' || k === 'notes' || k === 'objcModel' || k === 'objcRuntimeIndex') {
      continue;
    }
    clean[k] = v;
  }
  return clean;
}

/**
 * Executes decompilation off the main thread via Engine Worker when requested
 * or when the main-thread WASM guard is active, preserving `engine`,
 * `fallbackReason`, `loss_flags`, `partial`, and `reasons`.
 */
export async function decompileOffThread(model, opts = {}, rpcOpts = {}) {
  const signal = rpcOpts.signal ?? opts?.signal ?? null;
  if (signal?.aborted) {
    throw new AbortError(signal.reason ?? 'aborted');
  }

  const useWorker = Boolean(
    rpcOpts.client
    || rpcOpts.forceWorker
    || (isMainThreadWasmGuardEnabled() && !isInEngineWorker())
  );

  if (useWorker && !isInEngineWorker()) {
    const client = rpcOpts.client || getSharedEngineClient();
    const res = await client.call('decompile', {
      model,
      opts: toSerializableDecompileOpts(opts),
      withProof: Boolean(rpcOpts.withProof),
      proofOptions: rpcOpts.proofOptions || null,
    }, {
      signal,
      budgetUnits: rpcOpts.budgetUnits ?? opts?.budgetUnits ?? Infinity,
      nonInterruptible: Boolean(rpcOpts.nonInterruptible),
      estimatedUnits: rpcOpts.estimatedUnits ?? 0,
    });

    if (!res.ok) {
      if (res.error?.code === 'aborted') {
        throw new AbortError(res.error.reason ?? 'aborted');
      }
      throw new Error(res.error?.message || 'Worker decompile failed');
    }

    const value = res.value && typeof res.value === 'object' ? { ...res.value } : res.value;
    if (value && typeof value === 'object') {
      const meta = extractDecompileLimitationMeta(value, res.reasons);
      value.engine = meta.engine;
      value.fallbackReason = meta.fallbackReason;
      value.loss_flags = meta.loss_flags;
      value.partial = Boolean(res.partial || meta.partial);
      value.reasons = meta.reasons;
      value.budget = res.budget;
    }
    return value;
  }

  // In-worker or direct sync-compatible path with AbortSignal & metadata normalization
  const out = syncDecompile(model, opts);
  if (signal?.aborted) {
    throw new AbortError(signal.reason ?? 'aborted');
  }
  if (out && typeof out === 'object') {
    const meta = extractDecompileLimitationMeta(out);
    if (out.partial === undefined) out.partial = meta.partial;
    if (out.reasons === undefined) out.reasons = meta.reasons;
    if (out.loss_flags === undefined) out.loss_flags = meta.loss_flags;
  }
  return out;
}
