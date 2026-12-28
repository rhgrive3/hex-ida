import test from 'node:test';
import assert from 'node:assert/strict';

import { scanViewProjWasm } from '../../js/analysis/auto-view-proj-wasm.js';
import { findings } from '../../js/auto.js';

test('scanViewProjWasm returns empty result without requiring WASM when input is empty', () => {
  const res = scanViewProjWasm([], null, []);
  assert.equal(res.total, 0);
  assert.deepEqual(res.matches, []);
});

test('scanViewProjWasm enumerates real SymbolIndex addrs/names and fails closed with AUTO_WASM_REQUIRED', () => {
  const symbolIndexLike = {
    addrs: new BigUint64Array([0x4000n, 0x4004n]),
    names: ['GetWorldToScreen', 'MatrixPerspective'],
  };
  // PR #10225: test both the freshly built export and explicit unavailability.
  const result = scanViewProjWasm(symbolIndexLike, null, []);
  assert.equal(result.matches[0]?.name, symbolIndexLike.names[0]);
  assert.equal(result.matches[0]?.addr, symbolIndexLike.addrs[0]);
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(
      () => scanViewProjWasm(symbolIndexLike, null, []),
      (err) => err?.code === 'AUTO_WASM_REQUIRED',
    );
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
});

test('auto.js findings() surfaces view_proj_matrix signal', () => {
  const strings = [
    { text: 'ProjectWorldLocationToScreen', addr: 0xa000n, byteLen: 28 },
    { text: 'ViewProjectionMatrix', addr: 0xa020n, byteLen: 20 },
    { text: 'unrelated_text', addr: 0xa040n, byteLen: 14 },
  ];
  const program = {
    functionsReferencing: () => [{ addr: 0xb000n, site: 0xb010n }],
  };
  const symbols = {
    nameAt: () => 'project_target',
  };
  const hits = findings(strings, program, symbols, 20);
  const vpHits = hits.filter((h) => h.id === 'view_proj_matrix');
  assert.equal(vpHits.length, 2);
  assert.equal(vpHits[0].status, 'referenced');
  assert.equal(vpHits[0].users[0].name, 'project_target');
});
