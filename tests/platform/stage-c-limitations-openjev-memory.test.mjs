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
  requestJevFunctionAlternative,
} from '../../js/analysis/query/jev-advisory.js';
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

test('L9 Limitations UI collects partial/reasons, recordFallback telemetry, and ARM64 engine=js fallbackReason', () => {
  resetAllTelemetry();
  try {
    recordFallback('decompile:wasm_rejected');
    recordFallback('field_access_verifier:wasm_exception');

    const modelJa = collectResultLimitations({
      result: {
        engine: 'js',
        fallbackReason: 'wasm_rejected',
        loss_flags: 0x2,
        partial: true,
        reasons: [{ feature: 'structural_analysis', reason: 'budget_exhausted', stage: 'goals' }],
      },
      lang: 'ja',
    });

    assert.equal(modelJa.title, 'この結果の制限');
    assert.equal(modelJa.partial, true);
    assert.equal(modelJa.hasLimitations, true);
    assert.equal(modelJa.engine, 'js');
    assert.equal(modelJa.fallbackReason, 'wasm_rejected');
    assert.equal(modelJa.loss_flags, 2);
    assert.ok(modelJa.items.some((i) => i.code === 'wasm_rejected' && i.engine === 'js'));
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

test('L10 OpenJev sends x-hex-ai-capability header in sandbox embed (origin === "null")', async () => {
  const headersExplicit = buildJevRequestHeaders('test-key-12345678', {
    aiCapability: 'cap-token-abc',
  });
  assert.equal(headersExplicit.authorization, 'Bearer test-key-12345678');
  assert.equal(headersExplicit['x-hex-ai-capability'], 'cap-token-abc');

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
  } finally {
    if (prevCap === undefined) delete globalThis.__HEX_AI_CAPABILITY__;
    else globalThis.__HEX_AI_CAPABILITY__ = prevCap;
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
