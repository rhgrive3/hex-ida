// @ts-check
// Binary transport for automatic graphics depth-state discovery
// (`DepthEnable` / `DepthWrite` / `DepthFunc`).
// Classification runs exclusively in the shared C++20/WASM engine
// (`hex_auto_depth_state`). Automatic analysis fails closed with
// `AUTO_WASM_REQUIRED` when the engine operation is unavailable.
import { graphicsClassifier } from './auto-graphics-wasm.js';

const API_NAMES = Object.freeze([null, 'd3d', 'gl', 'metal', 'vulkan']);
const KIND_NAMES = Object.freeze([null, 'depthEnable', 'depthWrite', 'depthFunc', 'depthStateBind']);

const classifier = graphicsClassifier('auto_depth_state', API_NAMES, KIND_NAMES, 'api');
export const spec = classifier.spec;
export const hasDepthStateWasm = classifier.has;
export const scanDepthStateWasm = classifier.scan;
