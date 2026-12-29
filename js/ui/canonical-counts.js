// @ts-check
/**
 * Canonical count and byte-size authority for UI surfaces.
 *
 * Every screen that displays function counts or byte sizes reads through
 * getCanonicalCounts(app) so the numbers and their provenance never diverge,
 * and every label can state the exact kind of quantity being shown.
 */

/** What the total holds, in words, for a file whose total includes stubs. */
export function functionScopeText(functions, text) {
  const stubs = functions?.stubs || 0;
  return stubs ? text(`うち外部呼び出しの中継 ${stubs.toLocaleString()} 件`, `${stubs.toLocaleString()} of them call stubs`) : '';
}

export function functionCountLabel(state, text, partial = false) {
  if (state === 'indexing') return text('索引作成中…', 'Indexing…');
  if (state === 'partial' || partial) return text('一部の結果', 'Partial');
  if (state === 'initial') return text('初期件数', 'Initial');
  return '';
}

// REG-COUNT-GROWING (tests/issue-bainary-L5-canonical-counts.test.mjs): while bainary-test
// was indexed, "関数 153,492" and "名前 38,393 / 153,492" read as the size of
// the file, then became 174,698. A total that can still grow says so.
export function growingNote(state, text) {
  return state === 'indexing' ? text('（増加中）', ' (still growing)') : '';
}

/**
 * How many rows an index or a search holds. `atLeast` is for a scan that has
 * not covered the whole file, or a list with a limit: the number is a floor.
 */
export function resultCountText(count, text, { query = '', atLeast = false } = {}) {
  const n = Number(count).toLocaleString();
  const q = query.length > 24 ? query.slice(0, 23) + '…' : query;
  const ja = `${n} 件${atLeast ? '以上' : ''}`;
  if (!q) return text(ja, `${atLeast ? 'at least ' : ''}${n} ${count === 1 ? 'item' : 'items'}`);
  return text(`「${q}」に一致 ${ja}`, `${atLeast ? 'at least ' : ''}${n} ${count === 1 ? 'match' : 'matches'} for “${q}”`);
}

// Redraw on a stage transition, not on every progress tick of a large scan.
export function onFunctionIndexChange(app, update) {
  let previous = app.getAutoAnalysisState?.()?.staged?.status;
  const unsubscribe = app.subscribeAutoAnalysis?.(state => {
    const status = state?.staged?.status;
    if (status === previous) return;
    previous = status;
    update();
  });
  // REG-SIDEBAR-LATE-CLASSES (#10223): after a reopen the class owners arrive
  // when every stage is already done. They fold more library functions, so a
  // list that is not redrawn keeps a larger count than the function index.
  let fields = app.fields;
  // Manual discovery publishes symbols before clearing its busy promise.
  const unsubscribeDiscovery = app.store?.subscribe?.((_state, patch) => {
    if (!patch) return;
    const ownersChanged = Object.hasOwn(patch, 'symbolsGen') && app.fields !== fields;
    fields = app.fields;
    if (ownersChanged || Object.hasOwn(patch, 'functionDiscoveryBusy')) update();
  });
  const doc = typeof document === 'undefined' ? null : document;
  const onClasses = () => update();
  doc?.addEventListener?.('hex:wasm-analysis-updated', onClasses);
  return () => {
    unsubscribe?.();
    unsubscribeDiscovery?.();
    doc?.removeEventListener?.('hex:wasm-analysis-updated', onClasses);
  };
}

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
    v6State = app?.getAutoAnalysisState?.() ?? app?.v6Workbench?.getAutoAnalysisState?.() ?? null;
  } catch {
    v6State = null;
  }
  const cgStage = v6State?.staged?.stages?.callgraph ?? null;
  // REG-INDEX-COUNTS (issue-bainary-L5-canonical-counts): bainary-test
  // publishes 153,492 starts before indexing adds more. Ready symbols alone
  // do not establish a final count, even for exact function-start tables.
  const staged = v6State?.staged;
  const discoveryInProgress = Boolean(fileLoading || symbolsReady === false || app?.functionsBusy
    || staged?.status === 'running' || cgStage?.status === 'running');
  const partial = symbols?.functionStartsComplete === false || symbols?.functionDiscovery?.complete === false
    || symbols?.functionStartsCapped || symbols?.functionDiscovery?.capped
    || [staged?.stages?.names, cgStage].some(stage => stage?.partial || ['error', 'aborted', 'skipped'].includes(stage?.status))
    || ['aborted', 'error'].includes(staged?.status);
  const countState = discoveryInProgress ? 'indexing' : partial ? 'partial'
    : staged?.status === 'idle' && fileInfo ? 'initial' : 'complete';
  const callGraphInProgress = Boolean(
    cgStage && (cgStage.status === 'running' || cgStage.status === 'in_progress' || cgStage.status === 'pending'),
  );

  const hasIndexedLength = (col) => Array.isArray(col) || (ArrayBuffer.isView(col) && typeof (/** @type {any} */ (col)).length === 'number');
  const discovered = symbols?.functionCount != null
    ? toNonNegInt(symbols.functionCount)
    : (hasIndexedLength(symbols?.funcs) ? symbols.funcs.length : 0);

  // Starts inside stub sections: counted in `discovered`, and the reason the
  // total grows from 153,492 to 174,698 while bainary-test is indexed.
  let stubs = 0;
  if (typeof symbols?.functionCountIn === 'function') {
    for (const r of regions) if (r?.exec !== false && /stubs?\b|^\.plt/i.test(String(r?.name || ''))) stubs += toNonNegInt(symbols.functionCountIn(r));
  }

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
      stubs,
      symbolTable,
      callGraph,
      inProgress: discoveryInProgress,
      countState,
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

// REG-FUNCTION-SPLIT (tests/issue-bainary-L5-canonical-counts.test.mjs):
// an unfiltered page can show 134,365 of 174,698 discovered functions.
// Use the full index, never a page subtotal or a previous generation's split.
export function functionBreakdown(app, library, text) {
  const { discovered, countState } = getCanonicalCounts(app).functions;
  const parts = [text('関数 ', 'Functions ') + discovered.toLocaleString() + growingNote(countState, text)];
  const folded = library?.foldedCount;
  if (library?.total === discovered && Number.isSafeInteger(folded) && folded >= 0 && folded <= discovered) {
    parts.push(text('ライブラリ以外 ', 'Non-library ') + (discovered - folded).toLocaleString(),
      text('ライブラリ ', 'Library ') + folded.toLocaleString());
  }
  const state = functionCountLabel(countState, text, library?.ownerMetadataIncomplete);
  if (state) parts.push(state);
  return parts.join(' · ');
}
