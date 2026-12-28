// @ts-check
// Binary transport for automatic 3D bone-coordinate / skeleton / skinning discovery.
// Classification runs exclusively in the shared C++20/WASM engine
// (`hex_auto_bone_coords`). Automatic analysis fails closed with
// `AUTO_WASM_REQUIRED` when the engine operation is unavailable.
import { graphicsClassifier } from './auto-graphics-wasm.js';

const ENGINE_NAMES = Object.freeze([null, 'unity', 'unreal', 'raylib', 'generic']);
const KIND_NAMES = Object.freeze([null, 'boneTransform', 'boneMatrix', 'skeletonRef', 'skinning']);

const classifier = graphicsClassifier('auto_bone_coords', ENGINE_NAMES, KIND_NAMES);
export const spec = classifier.spec;
export const hasBoneCoordsWasm = classifier.has;
export const scanBoneCoordsWasm = classifier.scan;
