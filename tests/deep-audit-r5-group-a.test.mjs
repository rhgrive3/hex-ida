import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareSearchResults } from '../js/ai/interaction/omnibox.js';
import { createChatGPTSandboxHost } from '../js/userscript/chatgpt-sandbox-host.js';
import { DedicatedWorkerCoordinator } from '../js/userscript/dev/frame-mesh/dedicated-worker-coordinator.js';
import { SingleConversationWorkerCoordinator } from '../js/userscript/dev/single-tab/single-conversation-worker-coordinator.js';
import { DynamicTaskGraph } from '../js/userscript/dev/task-graph/dynamic-task-graph.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withUnhandledRejectionTracker(fn) {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await fn(unhandled);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled.map(String).join(', ')}`);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

test('R5-T03-1: omnibox compareSearchResults uses deterministic code-point ordering instead of localeCompare', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/ai/interaction/omnibox.js'), 'utf8');
  assert.doesNotMatch(src, /\.localeCompare\(/);

  // Equal score, equal length, equal address -> falls through to deterministic name tie-break
  const upper = { name: 'Zfoo', score: 100, addr: 0x1000n };
  const lower = { name: 'afoo', score: 100, addr: 0x1000n };
  assert.equal(compareSearchResults(upper, lower), -1, 'code-point order puts uppercase Z before lowercase a');
  assert.equal(compareSearchResults(lower, upper), 1);
  assert.equal(compareSearchResults(upper, { ...upper }), 0);
});

test('R5-T08-1: chatgpt-sandbox-host raceSandboxFailure absorbs losing-branch rejections without unhandledRejection', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'js/userscript/chatgpt-sandbox-host.js'), 'utf8');
  assert.match(src, /const op = Promise\.resolve\(operation\);[\s\S]*op\.catch\(\(\) => \{\}\);[\s\S]*fail\.catch\(\(\) => \{\}\);/);

  await withUnhandledRejectionTracker(async () => {
    const messageListeners = new Set();
    const postedToFrame = [];
    const fakeFrameWin = {
      postMessage(msg) { postedToFrame.push(msg); },
    };
    const fakeIframe = {
      tagName: 'IFRAME',
      style: {},
      setAttribute() {},
      remove() {},
      get contentWindow() { return fakeFrameWin; },
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeEl = () => {
      const node = {
        style: {},
        textContent: '',
        hidden: false,
        children: [],
        dataset: {},
        setAttribute() {},
        getAttribute() { return null; },
        append(...items) { node.children.push(...items); },
        remove() {},
        addEventListener() {},
        removeEventListener() {},
      };
      return node;
    };
    const fakeDoc = {
      documentElement: { append() {} },
      head: { append() {} },
      createElement(tag) { return tag === 'iframe' ? fakeIframe : fakeEl(); },
      getElementById() { return null; },
      querySelectorAll() { return []; },
    };
    const fakeWindow = {
      location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/' },
      addEventListener(type, fn) { if (type === 'message') messageListeners.add(fn); },
      removeEventListener(type, fn) { if (type === 'message') messageListeners.delete(fn); },
    };
    const host = createChatGPTSandboxHost({
      documentRef: fakeDoc,
      windowRef: fakeWindow,
      virtualSrc: 'https://hex.example/app',
      cspNonce: 'nonceR5Test123456',
      runtimeSourceProvider: () => new Uint8Array(16).buffer,
      runtimeContentHash: 'a'.repeat(64),
      bootstrapTimeoutMs: 5000,
      readyTimeoutMs: 5000,
      onPort: () => () => {},
    });
    const bootPromise = host.reload().catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    // Trigger sandbox failure while bootstrap is pending, then close cleanly
    for (const fn of [...messageListeners]) {
      fn({
        source: fakeFrameWin,
        origin: 'null',
        data: {
          type: 'hex.sandbox.error',
          protocol: 'hex-embed-v1',
          version: 1,
          error: 'simulated-sandbox-crash',
        },
      });
    }
    await bootPromise;
    host.destroy?.();
  });
});

test('R5-T08-2: DedicatedWorkerCoordinator absorbs late rejection from operation/nudge after close()', async () => {
  await withUnhandledRejectionTracker(async () => {
    let rejectSend;
    let rejectNudge;
    const controller = {
      on: () => () => {},
      observe: () => ({ state: 'working', generating: false }),
      isActive: () => false,
      result: () => ({ ok: true }),
      send: () => new Promise((_, rej) => { rejectSend = rej; }),
      nudge: () => new Promise((_, rej) => { rejectNudge = rej; }),
      stop: async () => ({}),
    };

    // Case 1: runTurn() loses race to closePromise, then operation rejects later
    const c1 = new DedicatedWorkerCoordinator({ controller, tabNodeId: 'tab-r5-1' });
    await c1.claim({ runId: 'run-1', workerId: 'worker-1' });
    const sendPromise = c1.send({ runId: 'run-1', workerId: 'worker-1', instruction: 'do work' });
    await Promise.resolve();
    c1.close();
    await assert.rejects(() => sendPromise, /Dedicated Worker closed/);
    rejectSend(new Error('late-send-reject'));

    // Case 2: nudge() with pendingTerminal loses race to closePromise, then nudge rejects later
    const c2 = new DedicatedWorkerCoordinator({ controller, tabNodeId: 'tab-r5-2' });
    await c2.claim({ runId: 'run-2', workerId: 'worker-2' });
    c2.armTerminal();
    const nudgePromise = c2.nudge({ runId: 'run-2', workerId: 'worker-2' });
    await Promise.resolve();
    c2.close();
    await assert.rejects(() => nudgePromise, /Dedicated Worker closed/);
    rejectNudge(new Error('late-nudge-reject'));
  });
});

test('R5-T08-3: SingleConversationWorkerCoordinator absorbs late rejection from operation/nudge after close()', async () => {
  await withUnhandledRejectionTracker(async () => {
    let rejectSend;
    let rejectNudge;
    const controller = {
      on: () => () => {},
      currentConversation: () => ({ id: 'conv-1', url: 'https://chatgpt.com/c/conv-1' }),
      workerConversation: () => ({ id: 'conv-1', url: 'https://chatgpt.com/c/conv-1' }),
      openConversation: async () => ({ id: 'conv-1' }),
      observe: () => ({ state: 'working', generating: false }),
      isActive: () => true,
      result: () => ({ ok: true }),
      send: () => new Promise((_, rej) => { rejectSend = rej; }),
      nudge: () => new Promise((_, rej) => { rejectNudge = rej; }),
      stop: async () => ({}),
    };

    // Case 1: runWorkerTurn() loses race to closePromise, then operation rejects later
    const c1 = new SingleConversationWorkerCoordinator({ controller, tabNodeId: 'tab-s-1' });
    c1.claimed = { runId: 'run-s1', workerId: 'worker-s1', supervisorConversation: null, workerConversation: { id: 'conv-1' } };
    const turnPromise = c1.runWorkerTurn(() => controller.send());
    await Promise.resolve();
    c1.close();
    await assert.rejects(() => turnPromise, /Single-tab Worker coordinator closed/);
    rejectSend(new Error('late-single-turn-reject'));

    // Case 2: nudge() with pendingTerminal loses race to closePromise, then nudge rejects later
    const c2 = new SingleConversationWorkerCoordinator({ controller, tabNodeId: 'tab-s-2' });
    c2.claimed = { runId: 'run-s2', workerId: 'worker-s2', supervisorConversation: null, workerConversation: { id: 'conv-1' } };
    c2.armTerminal();
    const nudgePromise = c2.nudge({ runId: 'run-s2', workerId: 'worker-s2' });
    await Promise.resolve();
    c2.close();
    await assert.rejects(() => nudgePromise, /Single-tab Worker coordinator closed/);
    rejectNudge(new Error('late-single-nudge-reject'));
  });
});

test('R5-T08-4: DynamicTaskGraph.awaitAttemptPhase absorbs late rejections on both operation and cancellation', async () => {
  await withUnhandledRejectionTracker(async () => {
    const makeGraph = (id) => new DynamicTaskGraph({
      graphId: id,
      tasks: [{ id: 't1', instruction: 'work', dependencies: [] }],
      maxConcurrency: 1,
      workerPool: {},
      now: () => '2026-11-29T00:00:00.000Z',
      sleep: async () => {},
      pollMs: 10,
      cleanupTimeoutMs: 100,
    });

    // Case 1: remaining == null, graph aborts first, then operation rejects late
    const g1 = makeGraph('graph-r5-1');
    let rejectOp;
    const p1 = g1.awaitAttemptPhase(
      () => new Promise((_, rej) => { rejectOp = rej; }),
      { taskId: 't1' },
      { taskDeadlineMs: null, watchdogDeadlineMs: null },
      'dispatch',
    );
    await Promise.resolve();
    g1.abortController.abort('user-cancelled');
    await assert.rejects(() => p1, /cancelled/i);
    rejectOp(new Error('late-op-reject-after-abort'));

    // Case 2 (Gate 1 ADJUST): operation resolves first, then cancellation aborts later -> no unhandledRejection
    const g2 = makeGraph('graph-r5-2');
    const val = await g2.awaitAttemptPhase(
      async () => 'done-early',
      { taskId: 't1' },
      { taskDeadlineMs: null, watchdogDeadlineMs: null },
      'dispatch',
    );
    assert.equal(val, 'done-early');
    g2.abortController.abort('late-cancel');
  });
});
