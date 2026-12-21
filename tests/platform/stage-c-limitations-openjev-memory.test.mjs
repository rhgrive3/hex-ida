import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectResultLimitations,
  renderLimitationsPanel,
  describeLimitationReason,
} from '../../js/ui/limitations-panel.js';
import {
  recordFallback,
  resetAllTelemetry,
} from '../../js/core/wasm-telemetry.js';
import {
  buildJevRequestHeaders,
  isTrustedJevRelayEndpoint,
  requestJevFunctionAlternative,
} from '../../js/analysis/query/jev-advisory.js';
import { setAuthContext, getAuthContext } from '../../js/auth/runtime-context.js';
import { createEngineClient } from '../../js/platform/engine-worker-client.js';
import { WorkBudget } from '../../js/platform/work-budget.js';
import { runResumableStructuralAnalysis } from '../../js/analysis/resumable-analysis.js';

function createMiniDom() {
  function makeEl(tag) {
    return {
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      textContent: '',
      open: false,
      children: [],
      appendChild(child) {
        this.children.push(child);
        return child;
      },
    };
  }
  return { createElement: makeEl };
}

test('L9 Limitations UI collects partial/reasons, opt-in telemetry, ARM64 fallbackReason, and deduplicates normalized keys', () => {
  resetAllTelemetry();
  try {
    recordFallback('decompile:wasm_rejected');
    recordFallback('field_access_verifier:wasm_exception');

    // By default (includeTelemetry omitted), global telemetry must NOT leak into a clean result
    const cleanDefault = collectResultLimitations({
      result: { engine: 'wasm', partial: false, reasons: [] },
      lang: 'ja',
    });
    assert.equal(cleanDefault.hasLimitations, false);
    assert.equal(cleanDefault.count, 0);

    // Explicit opt-in includeTelemetry: true collects global telemetry AND deduplicates decompile:wasm_rejected
    const modelJa = collectResultLimitations({
      result: {
        engine: 'js',
        fallbackReason: 'wasm_rejected',
        loss_flags: 0x2,
        partial: true,
        reasons: [
          { feature: 'structural_analysis', reason: 'budget_exhausted', stage: 'goals' },
          { feature: 'decompile', reason: 'wasm_rejected' },
        ],
      },
      includeTelemetry: true,
      lang: 'ja',
    });

    assert.equal(modelJa.title, 'この結果の制限');
    assert.equal(modelJa.partial, true);
    assert.equal(modelJa.hasLimitations, true);
    assert.equal(modelJa.engine, 'js');
    assert.equal(modelJa.fallbackReason, 'wasm_rejected');
    assert.equal(modelJa.loss_flags, 2);
    const rejectedItems = modelJa.items.filter((i) => i.feature === 'decompile' && i.code === 'wasm_rejected');
    assert.equal(rejectedItems.length, 1, 'duplicate decompile:wasm_rejected rows must be merged');
    assert.equal(rejectedItems[0].engine, 'js');
    assert.ok(modelJa.items.some((i) => i.code === 'loss_flags_nonzero'));
    assert.ok(modelJa.items.some((i) => i.code === 'budget_exhausted'));
    assert.ok(modelJa.items.some((i) => i.feature === 'field_access_verifier' && i.code === 'wasm_exception'));

    const dom = createMiniDom();
    const el = renderLimitationsPanel(modelJa, { documentImpl: dom });
    assert.equal(el.className, 'ui-result-limitations');
    assert.equal(el.dataset.hasLimitations, 'true');
    assert.equal(el.children[0].tagName, 'DETAILS');
    assert.equal(el.children[0].open, true);
    assert.ok(el.children[0].children[0].textContent.includes('この結果の制限'));
    assert.equal(el.children[0].children[1].children.length, modelJa.items.length);

    // English localization
    const enDesc = describeLimitationReason('budget_exhausted', 'en');
    assert.ok(enDesc.includes('work budget'));
  } finally {
    resetAllTelemetry();
  }
});

test('L10 OpenJev sends x-hex-ai-capability only to trusted relay, never to api.openjev.sh, and wires getAuthContext()', async () => {
  // Trusted relay receives x-hex-ai-capability
  assert.equal(isTrustedJevRelayEndpoint('/api/jev/systemone'), true);
  assert.equal(isTrustedJevRelayEndpoint('https://hex.example/api/jev/systemone'), true);
  assert.equal(isTrustedJevRelayEndpoint('https://api.openjev.sh/v1/systemone'), false);
  assert.equal(isTrustedJevRelayEndpoint('https://api.openjev.sh/api/jev/systemone'), false);
  assert.equal(isTrustedJevRelayEndpoint('https://untrusted.example/v1/systemone'), false);

  const headersTrusted = buildJevRequestHeaders('test-key-12345678', {
    endpoint: '/api/jev/systemone',
    aiCapability: 'cap-token-abc',
  });
  assert.equal(headersTrusted.authorization, 'Bearer test-key-12345678');
  assert.equal(headersTrusted['x-hex-ai-capability'], 'cap-token-abc');

  // External api.openjev.sh must NEVER receive x-hex-ai-capability
  const headersExternal = buildJevRequestHeaders('test-key-12345678', {
    endpoint: 'https://api.openjev.sh/v1/systemone',
    aiCapability: 'cap-token-abc',
  });
  assert.equal(headersExternal.authorization, 'Bearer test-key-12345678');
  assert.equal(headersExternal['x-hex-ai-capability'], undefined);

  const captured = [];
  const fakeFetch = async (url, init) => {
    captured.push({ url, headers: init.headers });
    return {
      ok: true,
      async json() {
        return {
          model: 'openjev',
          answers: { pick: { type: 'choice', choice: 'c0', confidence: 0.91 } },
        };
      },
    };
  };

  // 1. Trusted relay with global __HEX_AI_CAPABILITY__
  const prevCap = globalThis.__HEX_AI_CAPABILITY__;
  globalThis.__HEX_AI_CAPABILITY__ = 'sandbox-null-origin-cap';
  try {
    const res = await requestJevFunctionAlternative(
      'add gold',
      [
        { addr: 0x1000n, name: 'addGold', score: 0.8 },
        { addr: 0x2000n, name: 'subGold', score: 0.4 },
      ],
      {
        enabled: true,
        apiKey: 'test-key-12345678',
        endpoint: 'https://hex.example/api/jev/systemone',
        fetchImpl: fakeFetch,
      },
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headers['x-hex-ai-capability'], 'sandbox-null-origin-cap');
    assert.equal(res.advisory?.source, 'jev');
    assert.equal(res.advisory?.candidate?.name, 'addGold');

    // 2. External api.openjev.sh must NOT receive x-hex-ai-capability even when global cap is set
    await requestJevFunctionAlternative(
      'add gold',
      [
        { addr: 0x1000n, name: 'addGold', score: 0.8 },
        { addr: 0x2000n, name: 'subGold', score: 0.4 },
      ],
      {
        enabled: true,
        apiKey: 'test-key-12345678',
        endpoint: 'https://api.openjev.sh/v1/systemone',
        fetchImpl: fakeFetch,
      },
    );
    assert.equal(captured.length, 2);
    assert.equal(captured[1].headers['x-hex-ai-capability'], undefined);
  } finally {
    if (prevCap === undefined) delete globalThis.__HEX_AI_CAPABILITY__;
    else globalThis.__HEX_AI_CAPABILITY__ = prevCap;
  }

  // 3. Production getAuthContext().auth.aiCapability() path on trusted relay
  const prevAuth = getAuthContext();
  setAuthContext({
    ...prevAuth,
    auth: {
      ...prevAuth.auth,
      async aiCapability() {
        return { capability: 'auth-context-cap-xyz' };
      },
    },
  });
  try {
    await requestJevFunctionAlternative(
      'add gold',
      [
        { addr: 0x1000n, name: 'addGold', score: 0.8 },
        { addr: 0x2000n, name: 'subGold', score: 0.4 },
      ],
      {
        enabled: true,
        apiKey: 'test-key-12345678',
        endpoint: '/api/jev/systemone',
        fetchImpl: fakeFetch,
      },
    );
    assert.equal(captured.length, 3);
    assert.equal(captured[2].headers['x-hex-ai-capability'], 'auth-context-cap-xyz');
  } finally {
    setAuthContext(prevAuth);
  }
});

test('L8/L10 Deterministic WorkBudget output & bounded worker memory footprint', async () => {
  const sample = {
    functions: Array.from({ length: 20 }, (_, i) => ({ addr: `0x${(0x1000 + i * 16).toString(16)}`, name: `f_${i}`, size: 32 })),
    calls: [{ from: '0x1000', to: '0x1010', kind: 'direct' }],
    objcSwift: [],
    classes: [],
    notable: [],
    findings: [],
    goals: [],
  };

  const fastRun = runResumableStructuralAnalysis(sample, { budget: new WorkBudget({ units: 500 }) });
  let cp = null;
  let slowRun = null;
  while (true) {
    slowRun = runResumableStructuralAnalysis(sample, { budget: new WorkBudget({ units: 3 }), checkpoint: cp });
    if (slowRun.complete) break;
    cp = slowRun.checkpoint;
  }
  assert.equal(JSON.stringify(fastRun.report), JSON.stringify(slowRun.report));

  // Verify worker lifecycle cleans up memory cleanly without leaking pending state
  const client = createEngineClient({ maxWorkers: 1 });
  try {
    const ping = await client.call('ping', { echo: 'mem-check' });
    assert.equal(ping.ok, true);
    const payload = new Uint8Array(64 * 1024);
    const loadRes = await client.loadBinary('mem-bin', payload);
    assert.equal(loadRes.ok, true);
    const relRes = await client.releaseBinary('mem-bin');
    assert.equal(relRes.ok, true);
    assert.equal(client.pendingCount, 0);
  } finally {
    await client.dispose();
  }
});

// #9993 B4 [89]: native advisory bits must survive in the ordinary result banner.
test('#9993 [89]: advisory flags stay visible in localized result summaries', () => {
  const unknownArgs = 1 << 1;
  const otherAdvisory = 1 << 2;
  for (const [lang, title] of [['ja', 'この結果の制限'], ['en', 'Result Limitations']]) {
    for (const field of ['lossFlags', 'loss_flags']) {
      for (const flags of [0, unknownArgs, unknownArgs | otherAdvisory]) {
        const data = { engine: 'wasm', [field]: flags };
        const model = collectResultLimitations({ result: data, lang });
        const panel = renderLimitationsPanel(model, { documentImpl: createMiniDom() });
        const [details] = panel.children;
        const [summary, list] = details.children;
        const present = flags !== 0;
        assert.equal(model.loss_flags, flags);
        assert.equal(model.partial, present);
        assert.equal(panel.dataset.hasLimitations, String(present));
        assert.equal(panel.dataset.partial, String(present));
        assert.equal(details.open, present);
        assert.equal(summary.textContent, `${title} (${Number(present)})`);
        assert.equal(list.children.length, Number(present));
        if (present) {
          assert.equal(list.children[0].dataset.code, 'loss_flags_nonzero');
          assert.ok(list.children[0].textContent.includes(`[loss_flags=0x${flags.toString(16)}]`));
        }
      }
    }
  }
});

