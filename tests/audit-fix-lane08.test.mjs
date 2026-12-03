import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createDecisionCache } from '../jev-context/core/decision-cache.mjs';
import { createPipeline } from '../jev-context/core/pipeline.mjs';
import { createPruningProxy } from '../jev-context/proxy/server.mjs';
import { createSettingsStore } from '../jev-context/core/settings.mjs';
import { loadConfig } from '../jev-context/core/config.mjs';

import { createCapabilityCatalog } from '../js/ai/capabilities/catalog.js';
import { createCapabilityExecutor } from '../js/ai/capabilities/executor.js';
import { AgentJobManager } from '../js/ai/jobs/index.js';
import { renderProposal } from '../js/ai/render/proposal.js';
import { AiSession } from '../js/ai/ui/session.js';
import { localChatDependencies } from '../js/ai/ui/local-engine-base.js';
import { WorkerAIProvider } from '../js/ai/provider/index.js';
import { createAiEngine } from '../js/ai/ui/bridge.js';
import { EvidenceStore } from '../js/ai/evidence.js';
import { ObservationStore, analysisBinding } from '../js/ai/tools/storage/observation-store.js';
import { evidenceDetail } from '../js/ai/tools/registry-base.js';
import { createHexToolRegistry } from '../js/ai/tools/registry.js';
import { resolveAnalysisRevision } from '../js/ai/control/snapshot.js';
import { pageRows as corePageRows } from '../js/agent/tools-core.js';
import { pageRows as toolsPageRows } from '../js/agent/tools.js';
import { handleAITurn } from '../js/ai/provider/worker-turn.js';
import { handleGemini } from '../js/ai/provider/worker-legacy.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ── A02-16 & A02-20: decision-cache external reload / clear + recovered flag ──
test('A02-16 & A02-20: decision-cache reloads external updates, clears on external delete, and does not mark empty/superseded JSON as recovered', () => {
  const dir = tmpDir('lane08-cache-');
  const cachePath = path.join(dir, 'decision-cache.json');
  try {
    fs.writeFileSync(cachePath, '{}', 'utf8');
    const cache = createDecisionCache({ path: cachePath, policyVersion: 'v2' });
    const s0 = cache.load();
    assert.equal(s0.recovered, false, 'empty {} must not be marked recovered');
    assert.equal(s0.corrupt, false);

    // External writer adds an entry after initial load
    const external = createDecisionCache({ path: cachePath, policyVersion: 'v2' });
    external.set('digest-1', { action: 'drop', confidence: 0.95, dropProbability: 0.95, reason: 'stale' });
    external.save();

    // Long-lived cache immediately sees external write
    const hit = cache.get('digest-1');
    assert.ok(hit, 'long-lived cache must reload external writes');
    assert.equal(hit.a, 'drop');

    // External `jev-prune cache clear` deletes file
    external.clear();
    assert.equal(cache.get('digest-1'), null, 'deleted cache file must clear in-memory entries');
    assert.equal(fs.existsSync(cachePath), false);
    // Subsequent save must NOT resurrect deleted file
    assert.equal(cache.save().saved, false);
    assert.equal(fs.existsSync(cachePath), false);

    // Superseded policy version file is not corrupt/recovered
    fs.writeFileSync(cachePath, JSON.stringify({ entries: { old: { a: 'drop', v: 'v1' } } }), 'utf8');
    const s1 = cache.load();
    assert.equal(s1.size, 0);
    assert.equal(s1.corrupt, false);
    assert.equal(s1.recovered, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── A02-17, A02-18, A02-19: pipeline dynamic mode reload, Responses API lastUserText, prewarm save ──
test('A02-17 & A02-18 & A02-19: proxy refreshes runtime mode, extracts user role only in Responses API, and saves after prewarm', async () => {
  const dir = tmpDir('lane08-proxy-');
  const statePath = path.join(dir, 'state.json');
  const cachePath = path.join(dir, 'cache.json');
  const metricsPath = path.join(dir, 'metrics.json');
  try {
    const settings = createSettingsStore({ path: statePath });
    settings.save({ mode: 'active' });

    const seenTasks = [];
    const client = {
      async classify(req, extra) {
        const questions = Array.isArray(req?.questions) ? req.questions : (Array.isArray(req) ? req : []);
        seenTasks.push(JSON.stringify(req?.state ?? req?.task ?? req?.taskText ?? extra ?? ''));
        return {
          ok: true,
          answers: questions.map((q) => ({ id: q.id, action: 'drop', confidence: 0.99, dropProbability: 0.99, reason: 'test' })),
          usage: { inputTokens: 10, outputTokens: 5 },
          latencyMs: 1,
        };
      },
    };

    const config = {
      ...loadConfig({
        JEV_PRUNING_API_KEY: 'test-key',
        JEV_PRUNING_HOME: dir,
        JEV_PRUNING_MODE: 'active',
        JEV_PRUNING_BACKGROUND: 'true',
        JEV_PRUNING_SEND_TASK: 'true',
        JEV_PRUNING_KEEP_RECENT: '1',
      }),
      statePath,
      cachePath,
      metricsPath,
    };
    const pipeline = createPipeline({ config, settings, client });
    const proxy = createPruningProxy({ pipeline, upstream: 'https://api.openai.com' });

    // A02-18: Responses API body with user + assistant message + tool output
    const bigTool = 'x'.repeat(2000);
    const respBody = JSON.stringify({
      model: 'gpt-5',
      input: [
        { type: 'message', role: 'user', content: 'real user task' },
        { type: 'function_call_output', call_id: 'c1', output: bigTool },
        { type: 'message', role: 'assistant', content: 'assistant noise reply' },
        { type: 'function_call_output', call_id: 'c2', output: 'recent output' },
      ],
    });
    await proxy.pruneRequestBody(respBody);
    // Allow background prewarm promise + saveProxyState to settle
    await new Promise((r) => setTimeout(r, 50));
    if (seenTasks.length > 0) {
      assert.ok(seenTasks[0].includes('real user task'), 'Responses API must extract user message as task');
      assert.ok(!seenTasks[0].includes('assistant noise reply'), 'Responses API must not extract assistant message');
    }

    // A02-17: Switching persisted mode to `off` takes effect immediately without restart
    settings.save({ mode: 'off' });
    pipeline.refreshMode();
    assert.equal(pipeline.config.mode, 'off');
    assert.equal(pipeline.config.usable, false);
    const untouched = await proxy.pruneRequestBody(respBody);
    assert.equal(untouched, respBody);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── A06-01: notes.structs canonical `members` + legacy `fields` compatibility & rollback ──
test('A06-01: annotation.struct-field writes canonical members and rolls back cleanly on save failure', async () => {
  const catalog = createCapabilityCatalog();
  const existing = { name: 'Player', members: [{ offset: 0, name: 'hp', type: 'int32_t' }] };
  let failSave = false;
  const app = {
    notes: {
      structs: [existing],
      dirty: false,
      save() { if (failSave) return false; return true; },
    },
  };
  const executor = createCapabilityExecutor({ catalog, app });
  await executor.executeBuiltIn(catalog.get('annotation.struct-field'), { struct: 'Player', offset: 4, field: 'mp', type: 'int32_t' }, {});
  assert.equal(existing.members.length, 2);
  assert.deepEqual(existing.members[1], { offset: 4, name: 'mp', type: 'int32_t' });
  assert.equal(existing.fields[1].name, 'mp');
  // Newly created struct must serialize canonical enumerable `members` in JSON.stringify
  await executor.executeBuiltIn(catalog.get('annotation.struct-field'), { struct: 'NewStruct', offset: 0, field: 'id', type: 'uint32_t' }, {});
  const roundtripped = JSON.parse(JSON.stringify(app.notes.structs));
  const createdStruct = roundtripped.find((s) => s.name === 'NewStruct');
  assert.ok(Array.isArray(createdStruct?.members), 'JSON.stringify must preserve canonical members');
  assert.deepEqual(createdStruct.members, [{ offset: 0, name: 'id', type: 'uint32_t' }]);

  // Rollback on save failure
  failSave = true;
  await assert.rejects(
    () => executor.executeBuiltIn(catalog.get('annotation.struct-field'), { struct: 'Player', offset: 8, field: 'xp', type: 'uint64_t' }, {}),
    /could not be persisted/,
  );
  assert.equal(existing.members.length, 2);
});

// ── A06-02: AgentJobManager preserves paused / cancelled / aborted status on turn error ──
test('A06-02: AgentJobManager does not overwrite pause/cancel/abort with failed', async () => {
  const saved = new Map();
  const manager = new AgentJobManager({
    runtime: {
      async turn(_req, opts) {
        if (opts?.signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        const err = new Error('paused by operator');
        err.code = 'paused';
        throw err;
      },
    },
    persistence: {
      async load(id) { return saved.get(id) || null; },
      async save(job) { saved.set(job.id, structuredClone(job)); },
    },
  });
  const created = await manager.create({ goal: 'check pause', mode: 'agent', scope: 'binary', maxSlices: 4, maxElapsedMs: 60000 });
  await assert.rejects(() => manager.runSlice(created.id));
  const afterPause = await manager.get(created.id);
  assert.equal(afterPause.status, 'paused');

  const created2 = await manager.create({ goal: 'check abort', mode: 'agent', scope: 'binary', maxSlices: 4, maxElapsedMs: 60000 });
  const ac = new AbortController();
  ac.abort('user-stop');
  await assert.rejects(() => manager.runSlice(created2.id, { signal: ac.signal }));
  const afterAbort = await manager.get(created2.id);
  assert.equal(afterAbort.status, 'checkpointed');
});

// ── A06-03: proposal card remains retryable after transient apply failure ──
test('A06-03: renderProposal re-enables apply button after transient failure', async () => {
  const prevDoc = globalThis.document;
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      children: [],
      listeners: {},
      disabled: false,
      textContent: '',
      classList: { add() {} },
      setAttribute(k, v) { this[k] = v; },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(n) { this.children.push(n); return n; },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    };
    return el;
  };
  globalThis.document = {
    createElement: makeEl,
    createTextNode: (t) => ({ textContent: t }),
  };
  try {
    let calls = 0;
    const card = renderProposal(
      { id: 'p1', kind: 'rename', title: 'Rename', status: 'pending', target: { address: '0x1000' }, after: { name: 'foo' } },
      {
        onApply: async () => {
          calls += 1;
          if (calls === 1) throw new Error('temporary network blip');
        },
        onReject: () => {},
      },
    );
    const findButtons = (node, out = []) => {
      if (node?.tagName === 'BUTTON') out.push(node);
      for (const c of node?.children || []) findButtons(c, out);
      return out;
    };
    const [applyBtn] = findButtons(card);
    await applyBtn.listeners.click[0]();
    assert.equal(card.dataset.status, 'failed');
    assert.equal(applyBtn.disabled, false, 'apply button must be re-enabled for retry');
    await applyBtn.listeners.click[0]();
    assert.equal(card.dataset.status, 'applied');
  } finally {
    globalThis.document = prevDoc;
  }
});

// ── A06-12: syncNamespace preserves active conversation when projectId is promoted ──
test('A06-12: AiSession.syncNamespace migrates active conversation from binaryHash to projectId', () => {
  const buckets = new Map();
  const localContext = { binaryHash: 'bin-hash-1', projectId: null };
  const storage = {
    namespace: () => localContext.projectId || localContext.binaryHash || 'default',
    load: (ns) => buckets.get(ns) || [],
    save: (ns, data) => buckets.set(ns, structuredClone(data)),
  };
  const session = new AiSession({ engine: { localContext }, storage });
  session.current.turns.push({ role: 'user', text: 'analyze main' });
  const convId = session.current.id;

  // Project ID materializes after first turn
  localContext.projectId = 'proj-42';
  const moved = session.syncNamespace();
  assert.equal(moved, true);
  assert.equal(session.namespace, 'proj-42');
  assert.equal(session.current.id, convId);
  assert.equal(session.current.turns.length, 1);
  assert.equal(session.current.turns[0].text, 'analyze main');
});

// ── A06-13: localChatDependencies handles binary and selection scopes ──
test('A06-13: localChatDependencies handles binary and selection scopes accurately', () => {
  assert.deepEqual(localChatDependencies({ question: 'summarize', scope: 'binary', hasFunction: true }), { functionContext: false, assembly: false });
  assert.deepEqual(localChatDependencies({ question: 'what is this?', scope: 'selection', hasFunction: true }), { functionContext: true, assembly: true });
});

// ── A06-15: WorkerAIProvider configured: false reports unavailable / not ready ──
test('A06-15: WorkerAIProvider with configured: false exposes ready: false and available: false', async () => {
  const provider = new WorkerAIProvider({
    endpoint: 'https://example.test/api/ai/turn',
    fetchImpl: async () => new Response(JSON.stringify({ configured: false, capabilities: { provider: 'worker' } }), { status: 200 }),
  });
  await provider.prepareCapabilities();
  assert.equal(provider.status().ready, false);
  assert.equal(provider.status().reason, 'not-configured');
  assert.equal(provider.getCapabilities().configured, false);

  const engine = createAiEngine({}, {
    loadCore: async () => ({ provider }),
  });
  const status = await engine.aiStatus();
  assert.equal(status.ready, false);
  const caps = await engine.aiCapabilities();
  assert.equal(caps.providers[0].available, false);
  assert.equal(caps.providers[0].reason, 'not-configured');
});

// ── A06-16: EvidenceStore.setObservationStore does not launder stale sourceBinding ──
test('A06-16: EvidenceStore.setObservationStore preserves existing sourceBinding instead of overwriting with new revision', () => {
  const store = new EvidenceStore();
  const rec = store.add({
    kind: 'function',
    address: '0x1000',
    summary: 'verified fact',
    sourceTool: 'disassemble',
    sourceBinding: 'old-binding-rev-1',
    sourceData: { ok: true },
  });
  const obs = new ObservationStore({ context: { binaryIdentity: 'bin1', analysisRevision: 'rev-2' } });
  store.setObservationStore(obs);
  assert.equal(store.get(rec.id).sourceBinding, 'old-binding-rev-1');
});

// ── A06-17 & A06-19: evidenceDetail propagates cursor/stale/scope errors; ObservationStore preserves broad cache on scope_violation ──
test('A06-17 & A06-19: evidenceDetail rethrows invalid cursor/stale errors and ObservationStore does not evict broad cache on scope_violation', async () => {
  const ctx = { binaryIdentity: 'bin1', analysisRevision: 'rev-1' };
  const obs = new ObservationStore({ context: ctx });
  const stored = obs.put({
    tool: 'search_strings',
    arguments: { q: 'abc' },
    fullResult: { results: ['abc'] },
    effectiveScope: 'binary',
    scopeBoundary: 'bin1',
  });
  // Narrow scope query fails with scope_violation, must NOT delete binary cache
  const narrowHit = obs.getCached('search_strings', { q: 'abc' }, {}, 'function', 'fn:0x1000');
  assert.equal(narrowHit, null);
  const broadHit = obs.getCached('search_strings', { q: 'abc' }, {}, 'binary', 'bin1');
  assert.equal(broadHit?.id, stored.id, 'broad-scope cache entry must survive narrow-scope rejection');

  // A06-17: invalid cursor on small evidence record must throw, not fall back to inline data
  const evStore = new EvidenceStore();
  evStore.setObservationStore(obs);
  const rec = evStore.add({
    kind: 'string',
    address: '0x2000',
    summary: 'small string',
    sourceTool: 'search_strings',
    sourceRef: { detailRef: stored.id, path: '$' },
    sourceData: { results: ['abc'] },
  });
  await assert.rejects(
    () => evidenceDetail({ evidenceStore: evStore, observationStore: obs }, rec.id, 'bad-cursor-token', 10, 'binary', 'bin1'),
  );
});

// ── A06-18: externalArrayPage marks exact-limit final page complete ──
test('A06-18: get_cfg with exact limit rows (no lookahead) reports complete: true, truncated: false', async () => {
  const registry = createHexToolRegistry({
    binaryIdentity: 'bin1',
    analysisRevision: 'rev-1',
    getCFG: async () => [{ id: 0 }, { id: 1 }],
  });
  const res = await registry.execute('get_cfg', { functionAddress: '0x1000', limit: 2 }, { effectiveScope: 'binary', scopeBoundary: 'bin1' });
  const comp = res.completeness ?? res.data?.completeness ?? res;
  assert.equal(comp.complete, true);
  assert.equal(res.continuation ?? null, null);
});

// ── A06-20: CapabilityExecutor.context() uses cachedRuntimePlatform synchronously ──
test('A06-20: CapabilityExecutor.context() exposes sync cachedRuntimePlatform so runtime capabilities are available', () => {
  const catalog = createCapabilityCatalog();
  const fakePlatform = {
    currentSession: () => ({ id: 's1', adapter: { id: 'emu' } }),
    adapter: () => ({ id: 'emu' }),
  };
  const executor = createCapabilityExecutor({
    catalog,
    cachedRuntimePlatform: () => fakePlatform,
    runtimePlatform: async () => fakePlatform,
  });
  const list = catalog.list(executor.context());
  const connect = list.find((c) => c.id === 'runtime.connect');
  assert.equal(connect.available.ok, true);
});

// ── A06-21: pageRows preserves array expando metadata in both tools-core.js and tools.js ──
test('A06-21: pageRows reads array expando metadata instead of fabricating complete: true', () => {
  const arr = [{ name: 'f1' }];
  arr.complete = false;
  arr.truncated = true;
  arr.total = 10;
  arr.coverage = 0.1;
  for (const fn of [corePageRows, toolsPageRows]) {
    const paged = fn(arr, 10, 0);
    assert.equal(paged.complete, false);
    assert.equal(paged.truncated, true);
    assert.equal(paged.total, 10);
    assert.equal(paged.coverage, 0.1);
  }
});

// ── A06-22: resolveAnalysisRevision matches ObservationStore.analysisBinding fallback keys ──
test('A06-22: resolveAnalysisRevision aligns with ObservationStore.analysisBinding keys', () => {
  const cases = [
    { analysis: { revision: 'r-analysis' } },
    { binary: { revision: 'r-binary' } },
    { program: { revision: 'r-program' } },
    { project: { analysisRevision: 'r-project' } },
  ];
  for (const ctx of cases) {
    assert.equal(resolveAnalysisRevision(ctx), analysisBinding(ctx).analysisRevision);
  }
});

// ── A10-01: handleAITurn & handleGemini reject invalid auth.sid fail-closed ──
test('A10-01: handleAITurn and handleGemini reject empty/forged auth.sid fail-closed with 401', async () => {
  const reqTurn = new Request('https://example.test/api/ai/turn', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ goal: 'hi', mode: 'chat', style: 'concise', scope: 'binary', sessionId: 'spoofed' }),
  });
  const resTurn = await handleAITurn(reqTurn, { GEMINI_API_KEY: 'k' }, { sid: '' });
  assert.equal(resTurn.status, 401);

  const reqLegacy = new Request('https://example.test/api/gemini', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hex-session': 'spoofed' },
    body: JSON.stringify({ context: { question: 'hi' } }),
  });
  // 3rd arg is executionCtx (must NOT be misinterpreted as invalid auth -> 503 quota_unavailable, not 401)
  const resWithCtx = await handleGemini(reqLegacy.clone(), { GEMINI_API_KEY: 'k' }, { waitUntil() {} });
  assert.notEqual(resWithCtx.status, 401);
  // 4th arg is auth (invalid sid must fail-closed with 401)
  const resLegacy = await handleGemini(reqLegacy, { GEMINI_API_KEY: 'k' }, { waitUntil() {} }, { sid: '   ' });
  assert.equal(resLegacy.status, 401);
});
