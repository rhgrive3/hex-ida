// @ts-check
// Protected classic workers run at blob: URLs and cannot resolve the normal
// relative imports in words.js. Bundle only the scan APIs, without WASM bytes.
export {
  searchWorkerNumbers, wasmEngineBlock, wasmScanWorkerStrings, wasmDiscoveryRecords, wasmDiscoveryDecisions, wasmFunctionStream, DISCOVERY_SCAN_WORDS, wasmArm64FunctionDiscovery, wasmArm64FunctionMetadata,
  VALUE_SCAN_WORDS, getEngineMode, recordFallback,
  wasmClassifyArm64Batch, wasmCreateArm64ProgramScanSession, wasmScanArm64Values, wasmScanArm64FieldMatches,
  wasmDecodeArm64Word, wasmDecodeArm64Batch,
  wasmScanArm64Branches, wasmScanArm64LoopKills,
} from './hex-engine-bridge.js';
export { moveWideText } from './worker-scans-wasm.js';
