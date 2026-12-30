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
import { buildRenderProvenance } from '../../js/decompiler/phase8/render-provenance.js';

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
  assert.ok(Number.isSafeInteger(gen) && gen > 0);
  // Independently compute expected classifier & registry digest to detect any
  // dropped field or divergence between lazy and eager computation.
  const expectedClassifierDigest = stableDigest({
    platformPredicate:String(second.platformPredicate ?? ''),
    callingConventions:String(second.callingConventions ?? ''),
    classifyArguments:String(second.classifyArguments ?? ''),
    classifyCallReturn:String(second.classifyCallReturn ?? ''),
    classifyFunctionReturn:String(second.classifyFunctionReturn ?? ''),
    classifyEntryRegister:String(second.classifyEntryRegister ?? ''),
    callerSaved:String(second.callerSaved ?? ''),
    calleeSaved:String(second.calleeSaved ?? ''),
    stackRules:String(second.stackRules ?? ''),
    redZone:String(second.redZone ?? ''),
    unwindRules:String(second.unwindRules ?? ''),
    defaultUnknownCallEffects:String(second.defaultUnknownCallEffects ?? ''),
  });
  const expectedDigest = `abi-registry:${stableDigest({
    id:second.id ?? null,
    semanticVersion:second.semanticVersion ?? null,
    semanticIdentity:second.semanticIdentity ?? null,
    architectureId:second.architectureId ?? null,
    supported:second.supported !== false,
    callingConventions:[...second.callingConventions()].map((v) => String(v).trim().toLowerCase()).filter(Boolean),
    generation:gen,
    classifierDigest:expectedClassifierDigest,
  })}`;
  assert.equal(digest, expectedDigest, 'lazy digest must equal independently computed registry digest');
  assert.equal(abiPluginRegistryDigest(second), digest);
});

test('REG-BOOT-LONGTASK: render-provenance lazy collator preserves Intl.Collator en ordering', () => {
  // UTF-16 code-unit order puts 'B' (66) before 'a' (97), whereas Intl.Collator('en')
  // puts 'a' before 'B'. Exercise buildRenderProvenance() so compareEn is invoked.
  const map = buildRenderProvenance({
    snapshotId: 'snap-boot-collator',
    result: {
      lines: [
        {
          kind: 'stmt',
          text: 'x = 1;',
          source: { ir: ['B', 'a'] },
        },
      ],
    },
  });
  const entity = Object.values(map.entities)[0];
  assert.ok(entity, 'buildRenderProvenance must emit an entity');
  assert.deepEqual(entity.origins.ir, ['a', 'B'], 'origins.ir must follow Intl.Collator(en) order');
  const reverseIrKeys = Object.keys(map.reverse).filter((k) => k.startsWith('ir:'));
  assert.deepEqual(reverseIrKeys, ['ir:a', 'ir:B'], 'reverse index keys must follow Intl.Collator(en) order');
});
