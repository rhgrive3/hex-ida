import test from 'node:test';
import assert from 'node:assert/strict';

import { scanBoneCoordsWasm } from '../../js/analysis/auto-bone-coords-wasm.js';
import { findings } from '../../js/auto.js';

test('scanBoneCoordsWasm returns empty result without requiring WASM when input is empty', () => {
  const res = scanBoneCoordsWasm([], null, []);
  assert.equal(res.total, 0);
  assert.deepEqual(res.matches, []);
});

test('scanBoneCoordsWasm enumerates real SymbolIndex addrs/names and fails closed with AUTO_WASM_REQUIRED', () => {
  const symbolIndexLike = {
    addrs: new BigUint64Array([0x2000n, 0x2004n]),
    names: ['UpdateModelAnimationBones', 'USkinnedMeshComponent::GetBoneMatrix'],
  };
  // PR #10225: test both the freshly built export and explicit unavailability.
  const result = scanBoneCoordsWasm(symbolIndexLike, null, []);
  assert.equal(result.matches[0]?.name, symbolIndexLike.names[0]);
  assert.equal(result.matches[0]?.addr, symbolIndexLike.addrs[0]);
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(
      () => scanBoneCoordsWasm(symbolIndexLike, null, []),
      (err) => err?.code === 'AUTO_WASM_REQUIRED',
    );
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
});

test('auto.js findings() surfaces bone_coords signal', () => {
  const strings = [
    { text: 'GetBoneMatrix', addr: 0x6000n, byteLen: 13 },
    { text: 'UpdateModelAnimationBones', addr: 0x6010n, byteLen: 25 },
    { text: 'unrelated_text', addr: 0x6020n, byteLen: 14 },
  ];
  const program = {
    functionsReferencing: () => [{ addr: 0x7000n, site: 0x7010n }],
  };
  const symbols = {
    nameAt: () => 'update_skeleton',
  };
  const hits = findings(strings, program, symbols, 20);
  const boneHits = hits.filter((h) => h.id === 'bone_coords');
  assert.equal(boneHits.length, 2);
  assert.equal(boneHits[0].status, 'referenced');
  assert.equal(boneHits[0].users[0].name, 'update_skeleton');
});

test('PR #10225: operation and engine are independent for qualified bone labels', () => {
  const result = scanBoneCoordsWasm([
    'SkinnedMeshRenderer: boneWeights',
    'USkeletalMeshComponent: BoneTransforms',
    'UnityEngine::GetBoneWorldPosition',
    'USkinnedMeshComponent::GetBoneTransform',
    'SkinnedMeshRenderer::GetBoneMatrix',
    'Mesh: boneWeights',
    'CustomSkeleton::GetBoneMatrix',
    'SkinnedMeshRenderer USkeletalMeshComponent boneWeights',
  ]);
  assert.deepEqual(result.matches.map(m => [m.engine, m.kind]), [
    ['unity', 'skinning'], ['unreal', 'boneMatrix'], ['unity', 'boneTransform'],
    ['unreal', 'boneTransform'], ['unity', 'boneMatrix'], ['generic', 'skinning'],
    ['generic', 'boneMatrix'], ['generic', 'skinning'],
  ]);
  assert.deepEqual(result.byEngine, { unity:3, unreal:2, raylib:0, generic:3 });
  assert.deepEqual(result.byKind, { boneTransform:2, boneMatrix:3, skeletonRef:0, skinning:3 });
});
