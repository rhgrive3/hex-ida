'use strict';

importScripts('./worker-legacy.js');
importScripts('./worker-fixes.js');
importScripts('./worker-xref-memory-fix.js');
importScripts('./worker-function-provenance-fix.js');
/* #1900 and #2117 share one prepass for conditional and direct back-edges. */
importScripts('./worker-loop-provenance-fix.js');
importScripts('./worker-loop-unconditional-fix.js');
/* #8255: apply authoritative ELF AArch64 mapping-data exclusions last. */
importScripts('./worker-data-in-code-fix.js');
