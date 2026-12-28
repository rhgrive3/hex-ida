// @ts-check
// Binary transport for automatic aim-assist parameter & logic discovery.
// Classification runs exclusively in the shared C++20/WASM engine
// (`hex_auto_aim_assist`). Automatic analysis fails closed with
// `AUTO_WASM_REQUIRED` when the engine operation is unavailable.
import { graphicsClassifier } from './auto-graphics-wasm.js';

const ENGINE_NAMES = Object.freeze([null, 'unity', 'unreal', 'generic']);
const KIND_NAMES = Object.freeze([
  null,
  'aimAssistCore',
  'aimMagnetism',
  'aimFriction',
  'aimGeometry',
]);

const classifier = graphicsClassifier('auto_aim_assist', ENGINE_NAMES, KIND_NAMES);
export const spec = classifier.spec;
export const hasAimAssistWasm = classifier.has;
export const scanAimAssistWasm = classifier.scan;
