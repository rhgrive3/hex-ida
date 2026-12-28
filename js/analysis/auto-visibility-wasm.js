// @ts-check
// Binary transport for automatic 3D visibility / occlusion / frustum-culling discovery.
// Classification runs exclusively in the shared C++20/WASM engine
// (`hex_auto_visibility`). Automatic analysis fails closed with
// `AUTO_WASM_REQUIRED` when the engine operation is unavailable.
import { graphicsClassifier } from './auto-graphics-wasm.js';

const ENGINE_NAMES = Object.freeze([
  null,
  'unity',
  'unreal',
  'gl',
  'metal',
  'd3d',
  'vulkan',
  'raylib',
  'generic',
]);
const KIND_NAMES = Object.freeze([
  null,
  'occlusionQuery',
  'frustumCull',
  'lineOfSight',
  'visibilityState',
]);

const classifier = graphicsClassifier('auto_visibility', ENGINE_NAMES, KIND_NAMES);
export const spec = classifier.spec;
export const hasVisibilityWasm = classifier.has;
export const scanVisibilityWasm = classifier.scan;
