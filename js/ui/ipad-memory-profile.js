// @ts-check
// These limits apply only to disposable presentation data. Never change the
// analysis budget, file identity or the number of results returned by a query.
const IPAD = Object.freeze({
  chunks: 12, concurrentChunks: 2, readAheadPages: 12, variablePages: 4,
  decompilations: 4, pseudocode: 24, notesPerChunk: 128, branchTargets: 16384,
  overscan: 4, sidebarOverscan: 4, sheetDepth: 3,
  graphNodes: 64, graphEdges: 128,
});

/**
 * REG-IPAD-BUDGET (tests/ui/ipad-comfort.test.mjs). Desktop-site iPadOS
 * advertises Macintosh even in Split View. A trackpad Mac has no touch screen.
 * @param {{userAgent?: string, maxTouchPoints?: number} | null} [device]
 */
export function ipadMemoryProfile(device = globalThis.navigator) {
  const ua = device?.userAgent || '';
  if (/\biPad\b/i.test(ua)) return IPAD;
  return /\bMacintosh\b/i.test(ua) && (device?.maxTouchPoints ?? 0) > 1 ? IPAD : null;
}
