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

test('#10079: check the actual plaintext size for both JS-only and rebuilt-WASM PRs', async () => {
  const { readFileSync } = await import('node:fs');
  const { parseRuntimeBuildBytes } = await import('../../tools/validation/runtime-size-gate.mjs');
  const line = 'built protected runtime 0123456789abcdef01234567 (41000000 -> 10000000 bytes)';
  assert.equal(parseRuntimeBuildBytes('prefix\n' + line + '\nsuffix'), 41000000);
  for (const bad of ['', line + '\n' + line, line.replace('41000000', '0'), line.replace('41000000', 'NaN')]) {
    assert.throws(() => parseRuntimeBuildBytes(bad), /runtime build/);
  }
  const workflow = readFileSync(new URL('../../.github/workflows/pr-fast-gate.yml', import.meta.url), 'utf8');
  for (const name of ['registry-wasm', 'registry-pr-fast']) {
    const job = workflow.split('  ' + name + ':\n')[1].split(/^  \S/m)[0];
    assert.match(job, /set -euo pipefail[\s\S]*?npm run userscript:build \| tee "\$build_log"\s+node tools\/validation\/runtime-size-gate\.mjs --build-log "\$build_log"/);
  }
});
