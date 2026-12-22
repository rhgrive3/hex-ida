'use strict';

importScripts('./worker-legacy.js');
importScripts('./scan-core.js');
importScripts('./worker-fixes.js');
importScripts('./worker-xref-memory-fix.js');
/* #1900 and #2117 share one prepass for conditional and direct back-edges. */
importScripts('./worker-loop-provenance-fix.js');
importScripts('./worker-loop-unconditional-fix.js');
importScripts('./worker-data-in-code-fix.js');

// REG-WORKER-DISPATCH (worker-fixes-hardening.test.mjs): load-time aliases
// used to bypass data-in-code filtering if scripts changed order. Only the
// message boundary selects the public operations. None replace the raw APIs.
const workerOperations = Object.freeze({
  getChunk: getChunkDataInCode,
  runSearch: runSearchDataInCode,
  findXrefs: findXrefsDataInCode,
  guessFunctions: guessFunctionsDataInCode,
  scanProgram: scanProgramDataInCode,
  getScanMeta: getProgramScanMeta,
});
