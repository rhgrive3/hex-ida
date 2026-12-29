// @ts-check
// R2-G-07: a matching filename cannot authorize a late result for a new
// file or slice. See tests/audit-track-r2-05-ui-panels.test.mjs.
export function capturePanelBinary(app, fileInfo = undefined) {
  const initialGen = app?.backend?.gen;
  const initialFile = fileInfo ?? app?.store?.get?.('fileInfo');
  const isCurrentBinary = () => app?.backend?.gen === initialGen && app?.store?.get?.('fileInfo') === initialFile;
  return { initialGen, isCurrentBinary };
}
