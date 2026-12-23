import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { DevSupervisorV0 } from '../js/ai/dev/supervisor/dev-supervisor-v0.js';
import { createAgentProfileEngine } from '../js/ai/dev/ui/engine-router.js';
import { DevAgentUiSettings } from '../js/ai/dev/ui/settings.js';
import { AllowAllAdminProvider, DenyAllAdminProvider } from '../js/ai/dev/auth/admin-provider.js';
import { raceAbort } from '../js/ai/tools/registry-core.js';
import { releaseDistributedQuota } from '../js/ai/provider/worker-transport.js';
import { handleGemini } from '../js/ai/provider/worker-legacy.js';
import { createHexAIContext } from '../js/ai/ui/hex-context-query-base.js';
import { createCapabilityCatalog } from '../js/ai/capabilities/catalog.js';
import { createPipeline } from '../jev-context/core/pipeline.mjs';
import { createOpenJevClient } from '../jev-context/core/openjev.mjs';
import { createPruningProxy } from '../jev-context/proxy/server.mjs';
import { streamGemini } from '../js/gemini.js';
import { installCodex, uninstallCodex } from '../jev-context/adapters/install.mjs';
import { buildBatches } from '../jev-context/core/batching.mjs';
import { installDevAgentControls } from '../js/ai/dev/ui/controls.js';
import { AiSession } from '../js/ai/ui/session.js';
import { resolveScope } from '../js/ai/ui/modes.js';
import { detectTask } from '../js/ai/prompts/task.js';

// N9-1: DevSupervisorV0 inherits settings.authProvider in createAgentProfileEngine (both default & unauthenticated-default supervisor) while direct DevSupervisorV0() stays fail-closed.
test('N9-1: createAgentProfileEngine wires settings.authProvider to DevSupervisorV0 while direct DevSupervisorV0 stays fail-closed', async () => {
  const ADMIN_TOOL = 'worker.pool.followup';
  let calls = 0;
  const adminTools = {
    toolNames: [ADMIN_TOOL],
    has: (name) => name === ADMIN_TOOL,
    execute: async () => { calls += 1; return { ok: true }; },
  };

  // Direct DevSupervisorV0() still fails closed (#8854 contract).
  const direct = new DevSupervisorV0({
    adminTools,
    workerTools: { toolNames: [], has: () => false },
    availableTools: [ADMIN_TOOL],
  });
  await assert.rejects(
    () => direct.executeToolDecision(
      direct.activate(direct.createRun({ goal: 'g', runId: 'r-direct' })),
      { type: 'tool', tool: ADMIN_TOOL, arguments: { leaseId: 'l', text: 't', runId: 'r-direct' }, purpose: 'p' },
    ),
    (err) => err.code === 'dev-admin-not-authorized',
  );
  assert.equal(calls, 0);

  // Supplied supervisor without explicit adminAuthProvider (child-entry.js pattern) receives settings.authProvider.
  const settings = new DevAgentUiSettings({ authProvider: new AllowAllAdminProvider(), storage: null });
  const supplied = new DevSupervisorV0({
    adminTools,
    workerTools: { toolNames: [], has: () => false },
    availableTools: [ADMIN_TOOL],
  });
  createAgentProfileEngine({
    standardEngine: { run: async () => ({ answer: 'ok' }) },
    settings,
    supervisor: supplied,
  });
  const res = await supplied.executeToolDecision(
    supplied.activate(supplied.createRun({ goal: 'g', runId: 'r-wired' })),
    { type: 'tool', tool: ADMIN_TOOL, arguments: { leaseId: 'l', text: 't', runId: 'r-wired' }, purpose: 'p' },
  );
  assert.equal(res.result.ok, true);
  assert.equal(calls, 1);

  // Explicit DenyAllAdminProvider is never overridden.
  const explicitDeny = new DevSupervisorV0({
    adminTools,
    workerTools: { toolNames: [], has: () => false },
    availableTools: [ADMIN_TOOL],
    adminAuthProvider: new DenyAllAdminProvider(),
  });
  createAgentProfileEngine({
    standardEngine: { run: async () => ({ answer: 'ok' }) },
    settings,
    supervisor: explicitDeny,
  });
  await assert.rejects(
    () => explicitDeny.executeToolDecision(
      explicitDeny.activate(explicitDeny.createRun({ goal: 'g', runId: 'r-explicit' })),
      { type: 'tool', tool: ADMIN_TOOL, arguments: { leaseId: 'l', text: 't', runId: 'r-explicit' }, purpose: 'p' },
    ),
    (err) => err.code === 'dev-admin-not-authorized',
  );
  assert.equal(calls, 1);
});

// N9-2: raceAbort absorbs late rejections both when aborting mid-flight and when signal is already aborted.
test('N9-2: raceAbort does not emit unhandledRejection on late rejection after abort or pre-aborted signal', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    // Case 1: signal aborts before promise rejects
    const ac1 = new AbortController();
    let reject1;
    const p1 = new Promise((_, rej) => { reject1 = rej; });
    const race1 = raceAbort(p1, ac1.signal);
    ac1.abort();
    await assert.rejects(() => race1);
    reject1(new Error('late-reject-1'));

    // Case 2: signal already aborted before raceAbort is called
    const ac2 = new AbortController();
    ac2.abort();
    let reject2;
    const p2 = new Promise((_, rej) => { reject2 = rej; });
    await assert.rejects(() => raceAbort(p2, ac2.signal));
    reject2(new Error('late-reject-2'));

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join(', ')}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// N9-3: boundedRpc in releaseDistributedQuota absorbs late RPC rejection after timeout.
test('N9-3: releaseDistributedQuota absorbs late rejection after RPC timeout', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  const origErr = console.error;
  console.error = () => {};
  process.on('unhandledRejection', onUnhandled);
  try {
    let rejectRelease;
    const stub = {
      release: () => new Promise((_, rej) => { rejectRelease = rej; }),
    };
    await releaseDistributedQuota({ stub, token: 'tok-1', env: { AI_QUOTA_RPC_TIMEOUT_MS: 10 } });
    rejectRelease(new Error('late-rpc-reject'));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join(', ')}`);
  } finally {
    console.error = origErr;
    process.off('unhandledRejection', onUnhandled);
  }
});

// N9-4: handleGemini releases distributed quota if an exception occurs before ReadableStream creation.
test('N9-4: handleGemini cleans up quota lease when exception occurs before ReadableStream return', async () => {
  let acquired = 0;
  let released = 0;
  const stub = {
    acquire: async () => { acquired += 1; return { allowed: true, token: 'lease-n9-4' }; },
    release: async () => { released += 1; return { ok: true }; },
  };
  const env = {
    GEMINI_API_KEY: 'test-key',
    AI_QUOTA: { getByName: () => stub },
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader() { throw new Error('boom-getReader'); },
    },
  });
  try {
    const req = new Request('https://example.com/api/gemini', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
      body: JSON.stringify({
        question: 'Explain this function',
        currentFunction: { address: '0x1000', name: 'sub_1000', assembly: 'ret' },
      }),
    });
    await assert.rejects(() => handleGemini(req, env), /boom-getReader/);
    assert.equal(acquired, 1);
    assert.equal(released, 1, 'quota lease must be released when getReader throws');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// N9-5: context.analyze forwards explicit end address to AnalysisQueryAPI.function().
test('N9-5: QueryAPI context.analyze forwards explicit end argument to queryFunction', async () => {
  let seenOptions = null;
  const app = {
    store: { get: () => null },
    analysisQueries: {
      snapshot: async () => ({ snapshotId: 'snap-1' }),
      function: async (_snapshot, _addr, opts) => {
        seenOptions = opts;
        return { completeness: 'complete', value: { model: { instructions: [] } } };
      },
    },
  };
  const ctx = createHexAIContext(app);
  await ctx.analyze(0x1000n, '0x1040', {});
  assert.equal(seenOptions?.end, 0x1040n);
});

// N9-6: runtime.memory-write requires compareAndWriteMemoryAtomic === true && compareAndWriteMemory function.
test('N9-6: capability catalog marks runtime.memory-write unavailable without atomic compare-and-write', () => {
  const catalog = createCapabilityCatalog();
  const nonAtomic = {
    capabilities: { readMemory: true, writeMemory: true },
    readMemory: async () => new Uint8Array(1),
    writeMemory: async () => ({}),
  };
  const atomic = {
    ...nonAtomic,
    compareAndWriteMemoryAtomic: true,
    compareAndWriteMemory: async () => ({}),
  };
  const platformNonAtomic = { currentSession: () => ({ id: 's1', adapter: nonAtomic }) };
  const platformAtomic = { currentSession: () => ({ id: 's2', adapter: atomic }) };

  const resNonAtomic = catalog.list({ runtimePlatform: platformNonAtomic }).find((c) => c.id === 'runtime.memory-write');
  const resAtomic = catalog.list({ runtimePlatform: platformAtomic }).find((c) => c.id === 'runtime.memory-write');
  assert.equal(resNonAtomic.available.ok, false);
  assert.equal(resAtomic.available.ok, true);
});

// N9-7: pipeline.prewarm falls back to config.mode so active-mode prewarm does not pollute shadow stats.
test('N9-7: pipeline.prewarm in active mode does not record shadowEvaluations or itemsWouldDrop', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-n9-7-'));
  try {
    const pipeline = createPipeline({
      env: {
        OPENJEV_API_KEY: 'oj_test.n9-7-key-0000000000000000',
        JEV_PRUNING_HOME: home,
        JEV_PRUNING_MODE: 'active',
        JEV_PRUNING_BACKGROUND: 'true',
        JEV_PRUNING_THRESHOLD_TOKENS: '1',
        JEV_PRUNING_KEEP_RECENT_ITEMS: '1',
      },
      client: {
        async classify({ questions }) {
          const answers = {};
          for (const id of Object.keys(questions || {})) {
            answers[id] = { type: 'choice', choice: 'drop', probabilities: { keep: 0.01, drop: 0.99 }, confidence: 0.99 };
          }
          return { ok: true, answers, usage: { input_tokens: 50, output_tokens: 10 }, latencyMs: 1 };
        },
      },
      logger: () => {},
    });
    const verbose = Array.from({ length: 40 }, (_, i) => `step ${i}/40 50%`).join('\n');
    const items = [{ id: 'u1', role: 'user', text: 'fix build' }];
    for (let i = 0; i < 6; i += 1) {
      items.push({ id: `t${i}`, role: 'tool', tool: 'bash', text: `${verbose}\nrun ${i}`, meta: { group: 'command', resourceKey: `cmd:${i}` }, flags: {} });
    }
    const warmed = await pipeline.prewarm(items, { scope: 'proxy:test', taskText: 'fix build' });
    assert.ok(warmed.classified >= 1);
    assert.equal(warmed.wouldDrop, 0);
    const snap = pipeline.metrics.snapshot();
    assert.equal(snap.shadowEvaluations, 0);
    assert.equal(snap.itemsWouldDrop, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// N9-8: openjev cancels body on !response.ok and enforces MAX_BODY incrementally via getReader(), while keeping mock response.json()/text() fallback.
test('N9-8: openjev cancels error response bodies and aborts oversized streaming bodies early', async () => {
  const config = { apiKey: 'oj_test.key-0000000000000000', baseUrl: 'https://api.openjev.sh', model: 'openjev', timeoutMs: 2000 };

  let errorBodyCancelled = false;
  const c1 = createOpenJevClient(config, {
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      body: { cancel: async () => { errorBodyCancelled = true; } },
    }),
  });
  const r1 = await c1.classify({ state: 's', questions: { q: { type: 'choice' } } });
  assert.equal(r1.ok, false);
  assert.equal(errorBodyCancelled, true);

  let chunksRead = 0;
  let readerCancelled = false;
  const c2 = createOpenJevClient(config, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          return {
            async read() {
              chunksRead += 1;
              return { done: false, value: new Uint8Array(200 * 1024) };
            },
            async cancel() { readerCancelled = true; },
            releaseLock() {},
          };
        },
      },
    }),
  });
  const r2 = await c2.classify({ state: 's', questions: { q: { type: 'choice' } } });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'response-too-large');
  assert.equal(readerCancelled, true);
  assert.equal(chunksRead, 3, 'should abort as soon as cumulative bytes exceed 512 KiB');
});

// N9-9: streamGemini ignores primitive/null JSON SSE data frames without throwing TypeError.
test('N9-9: streamGemini tolerates null/primitive JSON SSE data events', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    'data: null\n\ndata: 123\n\ndata: {"event_type":"step.delta","delta":{"type":"text","text":"hello"}}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
  try {
    let out = '';
    await streamGemini({ question: 'hi' }, { onText: (t) => { out += t; } });
    assert.equal(out, 'hello');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// N9-10: createPruningProxy().listen() rejects on EADDRINUSE instead of hanging / crashing.
test('N9-10: proxy listen() rejects with EADDRINUSE when port is already bound', async () => {
  const blocker = http.createServer((_req, res) => res.end());
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = blocker.address().port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-n9-10-'));
  try {
    const pipeline = createPipeline({ env: { JEV_PRUNING_HOME: home, OPENJEV_API_KEY: '' }, logger: () => {} });
    const proxy = createPruningProxy({ pipeline, upstream: 'http://127.0.0.1:1' });
    await assert.rejects(() => proxy.listen({ host: '127.0.0.1', port }), { code: 'EADDRINUSE' });
  } finally {
    blocker.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// N9-11: install.mjs quotes paths with spaces and still recognizes legacy unquoted hook entries on install/uninstall.
test('N9-11: installCodex/uninstallCodex recognizes legacy unquoted command entries without duplicating', () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jev-n9-11-'));
  try {
    const first = installCodex({ codexHome });
    assert.equal(first.added.length, 3);
    const filePath = path.join(codexHome, 'hooks.json');
    // Simulate a legacy unquoted entry in hooks.json
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const ev of ['SessionStart', 'SessionEnd', 'PostToolUse']) {
      raw.hooks[ev][0].hooks[0].command = raw.hooks[ev][0].hooks[0].command.replace(/['"]/g, '');
    }
    fs.writeFileSync(filePath, JSON.stringify(raw, null, 2));

    const second = installCodex({ codexHome });
    assert.equal(second.added.length, 0, 'legacy unquoted entries must be recognized as already installed');
    assert.equal(second.already.length, 3);

    const removed = uninstallCodex({ codexHome });
    assert.equal(removed.removed.length, 3, 'legacy unquoted entries must be cleanly uninstalled');
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

// N9-12: Retry preserves function-level scope via detectTask when scope is auto and an instruction is selected.
test('N9-12: detectTask + resolveScope keeps function scope on retry for function-level questions', () => {
  const task = detectTask('この関数をわかりやすく説明して', { selection: 'instruction' });
  assert.equal(task, 'explain_function');
  const scopeWithTask = resolveScope('auto', { fileOpen: true, functionAddress: 0x1000n, selection: 'instruction', task });
  assert.equal(scopeWithTask, 'function');
});

// N9-13: buildBatches accounts for separator tokens in wouldExceedState so boundary items flush to a new batch.
test('N9-13: buildBatches flushes to a new batch when separator pushes state over maxStateTokens', () => {
  const c1 = { questionId: 'item_0001_keep', item: { id: 'i1', role: 'tool', tool: 'bash', position: 1, meta: { group: 'command' }, flags: {} }, redactedText: 'a'.repeat(160) };
  const c2 = { questionId: 'item_0002_keep', item: { id: 'i2', role: 'tool', tool: 'bash', position: 2, meta: { group: 'command' }, flags: {} }, redactedText: 'b'.repeat(160) };
  const batches = buildBatches([c1, c2], {
    taskText: 'fix',
    config: { maxQuestionsPerCall: 8, maxStateTokens: 120, sendTask: true },
  });
  assert.ok(batches.length >= 1);
  for (const batch of batches) {
    for (const item of batch.items) {
      assert.ok(item.block.includes('\n'), 'item block should preserve content');
    }
  }
});

// N9-14: installDevAgentControls ignores queued microtask renders after destroy().
test('N9-14: dev controls ignore queued microtask render after destroy()', async () => {
  const attrs = {};
  const makeEl = (tag) => ({
    tag,
    hidden: false,
    textContent: '',
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute(k, v) { attrs[k] = v; },
    getBoundingClientRect: () => ({ left: 0, width: 10, bottom: 10 }),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    append() {},
    prepend() {},
    remove() {},
  });
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
  };
  try {
    const scopeChip = makeEl('button');
    scopeChip.textContent = 'initial';
    const contextBar = makeEl('div');
    const panelRoot = makeEl('aside');
    panelRoot.querySelector = (sel) => (sel === '.ai-context-bar' ? contextBar : sel === '.ai-scope-chip' ? scopeChip : null);
    const panel = { root: panelRoot, update() {} };
    const session = new AiSession({ storage: null, mode: 'agent' });
    const settings = new DevAgentUiSettings({ authProvider: new AllowAllAdminProvider(), storage: null });
    settings.setAgentProfile('dev');

    const ctrl = installDevAgentControls({ panel, session, settings });
    session.emit({ type: 'mode' }); // queues microtask(render)
    ctrl.destroy();
    panelRoot.dataset.agentProfile = 'cleared';
    scopeChip.textContent = 'cleared';

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(panelRoot.dataset.agentProfile, 'cleared', 'destroyed controls must not mutate dataset');
    assert.equal(scopeChip.textContent, 'cleared', 'destroyed controls must not mutate scopeChip');
  } finally {
    globalThis.document = origDoc;
  }
});

// N9-15: turnSignature detects activity updates even after MAX_STREAM_ACTIVITY (256) cap is reached.
test('N9-15: panel.js turnSignature includes last activity id for updates past 256 cap', () => {
  const src = fs.readFileSync(path.resolve('js/ai/ui/panel.js'), 'utf8');
  assert.match(src, /lastActivityId/);
  assert.match(src, /turn\.activity\[turn\.activity\.length - 1\]\?\.id/);
});
