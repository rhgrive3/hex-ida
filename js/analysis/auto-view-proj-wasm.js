// @ts-check
// Binary transport for automatic 3D View / Projection / MVP matrix & WorldToScreen discovery.
// Classification runs exclusively in the shared C++20/WASM engine
// (`hex_auto_view_proj`). Automatic analysis fails closed with
// `AUTO_WASM_REQUIRED` when the engine operation is unavailable.
import { graphicsClassifier } from './auto-graphics-wasm.js';

const ENGINE_NAMES = Object.freeze([
  null,
  'unity',
  'unreal',
  'raylib',
  'directx',
  'glm',
  'generic',
]);
const KIND_NAMES = Object.freeze([
  null,
  'worldToScreen',
  'viewMatrix',
  'projectionMatrix',
  'viewProjMatrix',
]);

const classifier = graphicsClassifier('auto_view_proj', ENGINE_NAMES, KIND_NAMES);
export const spec = classifier.spec;
export const hasViewProjWasm = classifier.has;
export const scanViewProjWasm = classifier.scan;
