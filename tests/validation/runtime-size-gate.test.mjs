import assert from 'node:assert/strict';
import test from 'node:test';
import { checkRuntimeSizeGate, parseMaxRuntimeBytes } from '../../tools/validation/runtime-size-gate.mjs';

test('parseMaxRuntimeBytes evaluates integer product expressions safely', () => {
  assert.equal(parseMaxRuntimeBytes('const MAX_RUNTIME_BYTES = 64 * 1024 * 1024;'), 67108864);
  assert.equal(parseMaxRuntimeBytes('const MAX_RUNTIME_BYTES = 32 * 1024 * 1024;'), 33554432);
  assert.throws(() => parseMaxRuntimeBytes('const MAX_RUNTIME_BYTES = process.exit(1);'));
});

test('runtime-size-gate passes for current committed runtime and fails above 95% ceiling', () => {
  const current = checkRuntimeSizeGate();
  assert.equal(current.ok, true, current.reason);
  assert.ok(current.runtimeBytes > 0);
  assert.ok(current.ratio < 0.95);

  const over = checkRuntimeSizeGate({ runtimeBytesOverride: Math.floor(current.maxPlaintextBytes * 0.96) });
  assert.equal(over.ok, false);
  assert.match(over.reason, /exceeds 95% ceiling/);
});
