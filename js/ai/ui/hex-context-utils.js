// @ts-check
export function normalizeOptions(options) {
  return options && typeof options === 'object' ? options : {};
}

export function toBigInt(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || !/^(?:0x[0-9a-f]+|-?[0-9]+)$/i.test(trimmed)) return null;
  try { return BigInt(trimmed); }
  catch { return null; }
}

export function queryCompleteness(result) {
  return result?.completeness ?? result?.status?.completeness ?? 'partial';
}

export function queryReason(result) {
  return result?.status?.reason ?? result?.reason ?? null;
}

export function isStale(error) {
  return error?.name === 'AnalysisSnapshotStaleError'
    || error?.code === 'ANALYSIS_SNAPSHOT_STALE';
}

export function abortIfNeeded(signal) {
  if (!signal?.aborted) return;
  if (signal.reason !== undefined) throw signal.reason;
  throw Object.assign(new Error('AbortError'), { name: 'AbortError', code: 'ABORT_ERR' });
}
