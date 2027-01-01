// @ts-check
import { buildFunctionSubstrings } from './function-substrings.js';

// REG-FUNCTION-SEARCH-WORKER (tests/ui/explorer-query-regressions.mjs).
// Each answer is also the acknowledgement for the next bounded batch.
// Only transfer the new offsets, never a buffer borrowed from the UI.
self.onmessage = ({ data }) => {
  const part = buildFunctionSubstrings(data.names, data.demangled);
  self.postMessage({ start:data.start, part }, part ? [part.ends.buffer] : []);
};
