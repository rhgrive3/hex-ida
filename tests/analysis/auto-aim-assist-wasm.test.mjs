import test from 'node:test';
import assert from 'node:assert/strict';

import { scanAimAssistWasm } from '../../js/analysis/auto-aim-assist-wasm.js';
import { findings } from '../../js/auto.js';

test('scanAimAssistWasm returns empty result without requiring WASM when input is empty', () => {
  const res = scanAimAssistWasm([], null, []);
  assert.equal(res.total, 0);
  assert.deepEqual(res.matches, []);
});

test('scanAimAssistWasm enumerates real SymbolIndex addrs/names and fails closed with AUTO_WASM_REQUIRED', () => {
  const symbolIndexLike = {
    addrs: new BigUint64Array([0x5000n, 0x5004n]),
    names: ['AimAssistStrength', '_ZN17APlayerController14ApplyAimAssistEf'],
  };
  // PR #10225: test both the freshly built export and explicit unavailability.
  const result = scanAimAssistWasm(symbolIndexLike, null, []);
  assert.equal(result.matches[0]?.name, symbolIndexLike.names[0]);
  assert.equal(result.matches[0]?.addr, symbolIndexLike.addrs[0]);
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(
      () => scanAimAssistWasm(symbolIndexLike, null, []),
      (err) => err?.code === 'AUTO_WASM_REQUIRED',
    );
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
});

test('auto.js findings() surfaces aim_assist signal', () => {
  const strings = [
    { text: 'AimAssistStrength', addr: 0xc000n, byteLen: 17 },
    { text: 'ReticleFriction', addr: 0xc020n, byteLen: 15 },
    { text: 'Friction', addr: 0xc040n, byteLen: 8 },
  ];
  const program = {
    functionsReferencing: () => [{ addr: 0xd000n, site: 0xd010n }],
  };
  const symbols = {
    nameAt: () => 'apply_aim_assist',
  };
  const hits = findings(strings, program, symbols, 20);
  const aimHits = hits.filter((h) => h.id === 'aim_assist');
  assert.equal(aimHits.length, 2);
  assert.equal(aimHits[0].status, 'referenced');
  assert.equal(aimHits[0].users[0].name, 'apply_aim_assist');
});
