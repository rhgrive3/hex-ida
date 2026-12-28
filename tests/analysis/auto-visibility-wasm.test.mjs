import test from 'node:test';
import assert from 'node:assert/strict';

import { scanVisibilityWasm } from '../../js/analysis/auto-visibility-wasm.js';
import { findings } from '../../js/auto.js';

test('scanVisibilityWasm returns empty result without requiring WASM when input is empty', () => {
  const res = scanVisibilityWasm([], null, []);
  assert.equal(res.total, 0);
  assert.deepEqual(res.matches, []);
});

test('scanVisibilityWasm enumerates real SymbolIndex addrs/names and fails closed with AUTO_WASM_REQUIRED', () => {
  const symbolIndexLike = {
    addrs: new BigUint64Array([0x3000n, 0x3004n]),
    names: ['GetRayCollisionMesh', 'AController::LineOfSightTo'],
  };
  assert.throws(
    () => scanVisibilityWasm(symbolIndexLike, null, []),
    (err) => err?.code === 'AUTO_WASM_REQUIRED',
  );
});

test('auto.js findings() surfaces visibility_occlusion signal', () => {
  const strings = [
    { text: 'LineOfSightTo', addr: 0x8000n, byteLen: 13 },
    { text: 'TestPlanesAABB', addr: 0x8010n, byteLen: 14 },
    { text: 'unrelated_text', addr: 0x8020n, byteLen: 14 },
  ];
  const program = {
    functionsReferencing: () => [{ addr: 0x9000n, site: 0x9010n }],
  };
  const symbols = {
    nameAt: () => 'check_visibility',
  };
  const hits = findings(strings, program, symbols, 20);
  const visHits = hits.filter((h) => h.id === 'visibility_occlusion');
  assert.equal(visHits.length, 2);
  assert.equal(visHits[0].status, 'referenced');
  assert.equal(visHits[0].users[0].name, 'check_visibility');
});
