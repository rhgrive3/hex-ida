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
  assert.throws(
    () => scanBoneCoordsWasm(symbolIndexLike, null, []),
    (err) => err?.code === 'AUTO_WASM_REQUIRED',
  );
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
