// @ts-check
// Protected classic workers run at blob: URLs and cannot resolve the normal
// relative imports in words.js. Bundle only the scan APIs, without WASM bytes.
export {
  VALUE_SCAN_WORDS, getEngineMode, recordFallback,
  wasmClassifyArm64Batch, wasmCreateArm64ProgramScanSession, wasmScanArm64Values,
  wasmDecodeArm64Word, wasmDecodeArm64Batch,
} from './hex-engine-bridge.js';
