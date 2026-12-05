// @ts-check
/**
 * Canonical count and byte-size authority for UI surfaces.
 *
 * Every screen that displays function counts or byte sizes reads through
 * getCanonicalCounts(app) so the numbers and their provenance never diverge,
 * and every label can state the exact kind of quantity being shown.
 */

function toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function toNullableNonNegInt(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function toNullableNonNegBigInt(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? BigInt(Math.trunc(value)) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(trimmed)) return BigInt(trimmed);
  }
  return null;
}

/**
 * Returns canonical counts and byte sizes with explicit provenance and
 * in-progress flags for the currently loaded binary.
 *
 * @param {object|null|undefined} app
 */
/** @param {any} app */
export function getCanonicalCounts(app) {
  const store = app?.store || null;
  const fileInfo = store?.get?.('fileInfo') || null;
  const sliceIndex = store?.get?.('sliceIndex') ?? -1;
  const slice = typeof app?.currentSlice === 'function'
    ? app.currentSlice()
    : (sliceIndex >= 0 ? fileInfo?.slices?.[sliceIndex] || null : null);
  const rawRegions = store?.get?.('regions');
  const regions = Array.isArray(rawRegions) ? rawRegions : [];
  const symbols = app?.symbols || null;

  const symbolsReady = store?.get?.('symbolsReady');
  const fileLoading = Boolean(store?.get?.('fileLoading'));
  let v6State = null;
  try {
    v6State = app?.v6Workbench?.getAutoAnalysisState?.() ?? null;
  } catch {
    v6State = null;
  }
  const cgStage = v6State?.staged?.stages?.callgraph ?? null;
  const discoveryInProgress = Boolean(fileLoading || symbolsReady === false);
  const callGraphInProgress = Boolean(
    cgStage && (cgStage.status === 'running' || cgStage.status === 'in_progress' || cgStage.status === 'pending'),
  );

  const hasIndexedLength = (col) => Array.isArray(col) || (ArrayBuffer.isView(col) && typeof (/** @type {any} */ (col)).length === 'number');
  const discovered = symbols?.functionCount != null
    ? toNonNegInt(symbols.functionCount)
    : (hasIndexedLength(symbols?.funcs) ? symbols.funcs.length : 0);

  const symbolTable = symbols?.symbolCount != null
    ? toNonNegInt(symbols.symbolCount)
    : (hasIndexedLength(symbols?.addrs) ? symbols.addrs.length : 0);

  const callGraph = toNullableNonNegInt(cgStage?.functionCount);

  const fileBytes = toNullableNonNegBigInt(fileInfo?.size);
  const sliceBytes = toNullableNonNegBigInt(slice?.size);

  let executableBytes = 0n;
  let hasExecRegions = false;
  for (const r of regions) {
    if (r?.exec && r.size != null) {
      const sz = toNullableNonNegBigInt(r.size);
      if (sz != null && sz > 0n) {
        executableBytes += sz;
        hasExecRegions = true;
      }
    }
  }

  return {
    functions: {
      discovered,
      symbolTable,
      callGraph,
      inProgress: discoveryInProgress,
      callGraphInProgress,
      sources: {
        discovered: 'app.symbols.functionCount',
        symbolTable: 'app.symbols.symbolCount',
        callGraph: 'app.v6Workbench.staged.stages.callgraph.functionCount',
      },
    },
    bytes: {
      file: fileBytes,
      slice: sliceBytes,
      executable: hasExecRegions ? executableBytes : null,
      sources: {
        file: 'store.fileInfo.size',
        slice: 'currentSlice.size',
        executable: 'store.regions[exec].size',
      },
    },
    inProgress: discoveryInProgress || callGraphInProgress,
  };
}
