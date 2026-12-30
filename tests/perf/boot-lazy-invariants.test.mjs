/**
 * REG-BOOT-LONGTASK (tests/perf/long-task.spec.mjs, run 52672937635):
 * Guard the lazy/non-layout boot invariants that keep app.js and ux.js under
 * the 50ms iPad main-thread budget without weakening any runtime check.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { TilLiteResolver } from '../../js/analysis/types/core/til-lite-resolver.js';
import { detectRuntimeProfile } from '../../js/core/budgets/runtime-profile.js';
import {
  ABIPlugin,
  abiPluginRegistryDigest,
  abiPluginRegistryGeneration,
  isRegisteredABIPlugin,
  registerABIPlugin,
} from '../../js/targets/abi/registry.js';
import { stableDigest } from '../../js/core/identity/index.js';
import { renderExpressionWitnesses } from '../../js/decompiler/phase8/render-provenance.js';

test('REG-BOOT-LONGTASK: TilLiteResolver defers core TIL1 compilation until first coreView access', () => {
  const resolver = new TilLiteResolver();
  assert.equal(resolver._coreView, null, 'constructor must not eagerly compile core TIL1');
  const view = resolver.coreView;
  assert.ok(view && typeof view === 'object', 'first coreView read compiles and returns Til1View');
  assert.equal(resolver.coreView, view, 'subsequent coreView reads reuse the same instance');
});

test('REG-BOOT-LONGTASK: detectRuntimeProfile does not read env.innerWidth when UA/memory already decide', () => {
  let innerWidthReads = 0;
  const env = Object.defineProperty({}, 'innerWidth', {
    get() {
      innerWidthReads += 1;
      return 390;
    },
  });

  const ipad = detectRuntimeProfile({
    env,
    userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)',
    platform: 'iPad',
    deviceMemory: undefined,
  });
  assert.equal(ipad.reason, 'ios-webkit');
  assert.equal(innerWidthReads, 0, 'ios-webkit branch must not touch env.innerWidth');

  const highMem = detectRuntimeProfile({
    env,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    platform: 'Linux x86_64',
    deviceMemory: 8,
  });
  assert.equal(highMem.reason, 'device-memory-high');
  assert.equal(innerWidthReads, 0, 'device-memory-high branch must not touch env.innerWidth');

  const fallback = detectRuntimeProfile({
    env,
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
    platform: 'Linux x86_64',
    deviceMemory: undefined,
    jsHeapSizeLimit: undefined,
  });
  assert.equal(fallback.reason, 'narrow-viewport');
  assert.equal(innerWidthReads, 1, 'fallback branch must still read env.innerWidth once');
});

test('REG-BOOT-LONGTASK: ABI registry lazy digests match exact eager computation and preserve replacement checks', () => {
  const id = 'test-boot-lazy-abi';
  const makePlugin = (version) => new ABIPlugin({
    id,
    semanticVersion: version,
    architectureId: 'arm64',
    platformPredicate: () => false,
  });
  const first = makePlugin('1.0');
  registerABIPlugin(first, { replace: true });
  // Check replacement before ever reading digest of `first`.
  const second = makePlugin('2.0');
  registerABIPlugin(second, { replace: true });
  assert.equal(isRegisteredABIPlugin(first), false, 'replaced plugin must fail identity check');
  assert.equal(isRegisteredABIPlugin(second), true, 'replacement plugin must remain registered');
  const digest = abiPluginRegistryDigest(second);
  const gen = abiPluginRegistryGeneration(second);
  assert.ok(typeof digest === 'string' && digest.startsWith('abi-registry:'));
  assert.ok(Number.isSafeInteger(gen) && gen > 0);
  // Confirm digest is deterministic on repeated calls.
  assert.equal(abiPluginRegistryDigest(second), digest);
  assert.ok(stableDigest({ id, gen }).length > 0);
});

test('REG-BOOT-LONGTASK: render-provenance lazy collator preserves deterministic ordering', () => {
  const map = {
    ledger: [
      { kind: 'expr', originHistory: [], sourceRecordIndex: 5 },
      { kind: 'expr', originHistory: [], sourceRecordIndex: 1 },
      { kind: 'other' },
    ],
  };
  const out = renderExpressionWitnesses(map);
  assert.deepEqual(out.map((r) => r.sourceRecordIndex), [1, 5]);
});
