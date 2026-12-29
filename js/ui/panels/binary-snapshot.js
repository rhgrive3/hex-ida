// @ts-check
// R2-G-07: a matching filename cannot authorize a late result for a new
// file or slice. See tests/audit-track-r2-05-ui-panels.test.mjs.
export function capturePanelBinary(app, fileInfo = undefined) {
  const initialGen = app?.backend?.gen;
  const initialFile = fileInfo ?? app?.store?.get?.('fileInfo');
  const isCurrentBinary = () => app?.backend?.gen === initialGen && app?.store?.get?.('fileInfo') === initialFile;
  return { initialGen, isCurrentBinary };
}

// Query-backed panels bind to the selected slice index. A switch within
// the same file can invalidate work even if fileInfo stays unchanged.
export function capturePanelSliceIndex(app) {
  const epoch = app.backend?.gen;
  const sliceIndex = app.store?.get?.('sliceIndex');
  return () => epoch === app.backend?.gen && sliceIndex === app.store?.get?.('sliceIndex');
}

// Metadata readers use the actual File and slice objects they read.
export function capturePanelFile(app, slice) {
  const file = app.store.get('file');
  const epoch = app.backend?.gen;
  const isCurrentFile = () => app.currentSlice() === slice
    && app.store.get('file') === file && app.backend?.gen === epoch;
  return { file, isCurrentFile };
}

export function isStaleSnapshot(error) {
  return error?.name === 'AnalysisSnapshotStaleError' || error?.code === 'ANALYSIS_SNAPSHOT_STALE';
}
