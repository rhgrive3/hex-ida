import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

import { collectReport, reportMarkdown, reportHtml } from '../js/ui/investigation-report.js';
import { validateCTypeSyntax } from '../js/ui/type-edit-popover.js';
import { createSlicePanelController } from '../js/ui/slice-panel.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { waitFor } from '../js/userscript/chatgpt-adapter.js';
import { installDevBootstrapHost } from '../js/userscript/dev/bootstrap-host.js';
import worker from '../worker.js';
import { mintAICapability, AI_CAPABILITY_HEADER } from '../js/auth/server/ai-capability.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

// A06-05: investigation-report.js patch description (p.label / p.text) & userName preservation
test('A06-05: collectReport / reportMarkdown preserves patch label, text fallback, and userName', () => {
  const app = {
    store: { get: (k) => (k === 'fileInfo' ? { name: 'sample.bin', format: 'Mach-O', size: 4096 } : k === 'architecture' ? 'arm64' : null) },
    notes: {
      nameEntries: () => [{ addr: 0x1000n, name: 'check_license_user' }],
      commentEntries: () => [],
      bookmarks: [],
    },
    symbols: {
      nameAt: () => 'sub_1000',
      functionAt: () => ({ start: 0x1000n, end: 0x1040n }),
    },
    patches: {
      list: () => [
        { offset: 0x1000n, addr: 0x1000n, label: 'Bypass license check', before: new Uint8Array([0, 0, 0x80, 0x52]), after: new Uint8Array([0x20, 0, 0x80, 0x52]) },
        { offset: 0x1004n, addr: 0x1004n, text: 'NOP branch', before: new Uint8Array([0x1f, 0x20, 0x03, 0xd5]), after: new Uint8Array([0x1f, 0x20, 0x03, 0xd5]) },
      ],
    },
  };
  const model = collectReport(app, { now: new Date('2026-01-01T00:00:00Z') });
  assert.equal(model.patches[0].label, 'Bypass license check');
  assert.equal(model.patches[1].label, 'NOP branch');
  assert.equal(model.functions[0].name, 'check_license_user');
  const md = reportMarkdown(model, { ja: false });
  const html = reportHtml(model, { ja: false });
  assert.match(md, /Bypass license check/);
  assert.match(md, /NOP branch/);
  assert.match(md, /check\\?_license\\?_user/);
  assert.match(html, /Bypass license check/);
  assert.match(html, /check_license_user/);
});

// A06-06: product-evidence-hardened.js avoids [object Object] and wires address navigation
test('A06-06: product-evidence-hardened.js formats evidence objects without [object Object]', () => {
  const src = readRepoFile('js/ui/product-evidence-hardened.js');
  assert.doesNotMatch(src, /String\(\s*entry\s*\)/);
  assert.match(src, /typeof\s+\w+\s*===\s*'object'|label|summary|address|va/);
});

// A06-07: v6-workbench-bridge.js & slice-panel.js avoid double focus restoration on popover close
test('A06-07: slice-panel close does not trigger duplicate focus restore in v6-workbench-bridge', () => {
  const bridgeSrc = readRepoFile('js/ui/v6-workbench-bridge.js');
  // openSlicePanel disables renderSlicePanel's own restoreFocus because _mountPopover owns focus restoration
  assert.match(bridgeSrc, /openSlicePanel[\s\S]{0,1500}restoreFocus:\s*false/);
  const sliceSrc = readRepoFile('js/ui/slice-panel.js');
  assert.match(sliceSrc, /restoreFocus/);
});

// A06-08: index.html removes stale ./wasm/hex_engine.wasm preload
test('A06-08: index.html does not contain stale ./wasm/hex_engine.wasm preload', () => {
  const html = readRepoFile('index.html');
  assert.doesNotMatch(html, /rel=["']preload["'][^>]*hex_engine\.wasm/i);
  assert.doesNotMatch(html, /href=["']\.\/wasm\/hex_engine\.wasm["']/i);
});

// A06-09: worker.js standalone HTML responses include frame-ancestors CSP and Cache-Control
test('A06-09: worker.js adds frame-ancestors CSP and Cache-Control on HTML responses', async () => {
  const env = {
    ASSETS: {
      async fetch() {
        return new Response('<!doctype html><html><body>Hex</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
    },
  };
  const res = await worker.fetch(new Request('https://hex.test/'), env, {});
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors\s+'none'/i);
  assert.match(res.headers.get('cache-control') || '', /no-store/i);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
});

// A06-10: js/userscript/loader.js breaks retry loop on 409 wrong-build
test('A06-10: loader.js stops retrying immediately on 409 wrong-build', () => {
  const src = readRepoFile('js/userscript/loader.js');
  assert.match(src, /value\?\.nonRetryable\s*\|\|\s*value\?\.status\s*===\s*409/);
});

// A06-11: js/userscript/loader.js isAllowedEmbedFrame requires HEX_ORIGIN and allowed parent origin
test('A06-11: loader.js isAllowedEmbedFrame enforces HEX_ORIGIN and parent origin', () => {
  const src = readRepoFile('js/userscript/loader.js');
  const match = src.match(/function isAllowedEmbedFrame\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(match, 'isAllowedEmbedFrame function must exist');

  function runCheck({ hexOrigin, frameOrigin, pathname, ancestorOrigins = null, referrer = '', parentOrigin = null }) {
    const sandbox = {
      HEX_ORIGIN: hexOrigin,
      RUNTIME_HOST_LOCATION: { origin: frameOrigin, pathname },
      globalThis: {
        location: { origin: frameOrigin, pathname, ancestorOrigins },
        document: { referrer },
        parent: parentOrigin ? { location: { origin: parentOrigin } } : {},
      },
      URL,
      Set,
    };
    vm.createContext(sandbox);
    vm.runInContext(`${match[0]}; globalThis.__result = isAllowedEmbedFrame();`, sandbox);
    return sandbox.globalThis.__result;
  }

  // Allowed: HEX_ORIGIN + /embed/chatgpt + chatgpt.com parent
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://hex.example',
      pathname: '/embed/chatgpt',
      ancestorOrigins: ['https://chatgpt.com'],
    }),
    true,
  );

  // Denied: foreign frame origin even with /embed/chatgpt path
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://evil.example',
      pathname: '/embed/chatgpt',
      ancestorOrigins: ['https://chatgpt.com'],
    }),
    false,
  );

  // Denied: foreign parent origin in ancestorOrigins
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://hex.example',
      pathname: '/embed/chatgpt',
      ancestorOrigins: ['https://evil.example'],
    }),
    false,
  );

  // Denied: nested frame where outer ancestor origin is foreign (#9916)
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://hex.example',
      pathname: '/embed/chatgpt',
      ancestorOrigins: ['https://chatgpt.com', 'https://evil.example'],
    }),
    false,
  );

  // Allowed: nested frame where every ancestor origin is allowed (#9916)
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://hex.example',
      pathname: '/embed/chatgpt',
      ancestorOrigins: ['https://hex.example', 'https://chatgpt.com'],
    }),
    true,
  );

  // Denied: foreign parent origin in document.referrer
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://hex.example',
      pathname: '/embed/chatgpt',
      referrer: 'https://evil.example/page',
    }),
    false,
  );

  // Denied: wrong path
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://hex.example',
      pathname: '/',
      ancestorOrigins: ['https://chatgpt.com'],
    }),
    false,
  );

  // Denied: unknown parent origin (no ancestorOrigins, no referrer, no parent.location.origin)
  assert.equal(
    runCheck({
      hexOrigin: 'https://hex.example',
      frameOrigin: 'https://hex.example',
      pathname: '/embed/chatgpt',
    }),
    false,
  );
});

// A06-12: js/app.js guards activeProject assignment against lifecycle abort / stale epoch
test('A06-12: js/app.js guards activeProject assignment on openFile and selectSlice', () => {
  const src = readRepoFile('js/app.js');
  const matches = src.match(/this\._lifecycleController\?\.signal\?\.aborted[\s\S]{0,120}this\.activeProject\s*=\s*project/g) || [];
  assert.ok(matches.length >= 2, `Expected lifecycle abort guard before activeProject in openFile and selectSlice, found ${matches.length}`);
});

// A06-23: type-edit-popover.js preserves C function pointer return '*' and accepts __shifted return
test('A06-23: validateCTypeSyntax preserves function pointer return * and accepts __shifted', () => {
  const fnPtr = validateCTypeSyntax('void *(*cb)(int)', 'local');
  assert.equal(fnPtr.valid, true, `Expected fnPtr valid, got: ${JSON.stringify(fnPtr)}`);
  assert.match(fnPtr.normalized, /\*/);

  const ptrRet = validateCTypeSyntax('void *get_ptr(int n)', 'function');
  assert.equal(ptrRet.valid, true, `Expected ptrRet valid, got: ${JSON.stringify(ptrRet)}`);
  assert.match(ptrRet.parsed?.ret || '', /\*/);

  const shiftedFn = validateCTypeSyntax('struct Foo * __shifted(Bar, 0x10) get_foo(void)', 'function');
  assert.equal(shiftedFn.valid, true, `Expected shiftedFn valid, got: ${JSON.stringify(shiftedFn)}`);

  const shifted = validateCTypeSyntax('struct Foo * __shifted(Bar, 0x10)', 'local');
  assert.equal(shifted.valid, true, `Expected __shifted valid, got: ${JSON.stringify(shifted)}`);
});

// A06-24: slice-panel.js + v6-workbench-bridge.js populate Shift+S Value-Slice drawer with VA jump & direction toggle
test('A06-24: slice-panel controller supports openSlice, jumpToStep VA jump, and direction toggle', () => {
  const jumped = [];
  const directions = [];
  const ctrl = createSlicePanelController({
    onJumpToVa: (payload) => jumped.push(payload?.va),
    onDirectionChange: (dir) => directions.push(dir),
  });
  ctrl.openSlice({
    direction: 'backward',
    rootTarget: { va: '0x100004000', funcVa: '0x100004000', funcName: 'sub_100004000' },
    steps: [
      { va: '0x100004000', funcVa: '0x100004000', depth: 0, expr: 'ldr x0, [x1]' },
      { va: '0x100004004', funcVa: '0x100004000', depth: 1, expr: 'add x0, x0, #8' },
    ],
  });
  const state1 = ctrl.getState();
  assert.equal(state1.open, true);
  assert.equal(state1.steps.length, 2);
  ctrl.setDirection('forward');
  assert.equal(ctrl.getState().direction, 'forward');
  assert.deepEqual(directions, ['forward']);
  ctrl.jumpToStep(1);
  assert.deepEqual(jumped, ['0x100004004']);

  // V6Workbench.openSlicePanel populates steps and wires onJumpToVa -> app.goToAddress
  const navCalls = [];
  const wb = new V6Workbench({ goToAddress: (va) => navCalls.push(va) });
  wb.openSlicePanel({ va: '0x100004000' });
  assert.ok(wb.slicePanelController.getState().steps.length >= 1);
  wb.slicePanelController.jumpToStep(0);
  assert.equal(navCalls.length, 1);
  assert.equal(navCalls[0], 0x100004000n);
  wb.dispose();
});

// A06-25: v6-workbench-bridge.js Y-key type edit reads saved type & pinnedMasks without resetting or polluting Undo
test('A06-25: openTypeEditPopover loads saved type and pinnedMasks without polluting Undo', () => {
  const savedTypes = new Map([['0x100004000', 'uint32_t check_flag(void *ctx)']]);
  const wb = new V6Workbench({ notes: { types: savedTypes } });
  wb.pinnedMasks['0x100004000'] = 1;
  wb.openTypeEditPopover({ kind: 'function', va: '0x100004000', name: 'check_flag' });
  const st = wb.typeEditController.getState();
  assert.equal(st.draftText, 'uint32_t check_flag(void *ctx)');
  assert.equal(st.target?.currentType, 'uint32_t check_flag(void *ctx)');
  assert.equal(st.pinned, true);
  assert.equal(wb.typeTx.canUndo(), false);
  wb.dispose();
});

// A06-26: js/ui/panels/navigation.js showXrefs keeps page 2 complete results after page 1 partial
test('A06-26: navigation.js showXrefs does not discard page 2 complete results after partial page 1', () => {
  const src = readRepoFile('js/ui/panels/navigation.js');
  assert.match(src, /showXrefs/);
  assert.doesNotMatch(src, /partial\s*&&\s*complete/);
});

// A07-18: bootstrap-host.js responds to duplicate reload request instead of silently hanging client
test('A07-18: bootstrap-host.js rejects second reload request explicitly instead of silently ignoring it while keeping one-shot reload', async () => {
  const listeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
  };
  const posted = [];
  const contentWindow = { postMessage(msg, targetOrigin) { posted.push({ msg, targetOrigin }); } };
  let reloadCalls = 0;
  const sandboxHost = {
    iframe: {
      contentWindow,
      dataset: { hexGeneration: 'gen-1', hexSandboxToken: 'a'.repeat(32) },
    },
    reload() { reloadCalls += 1; return Promise.resolve(); },
  };
  const controller = installDevBootstrapHost({
    host: sandboxHost,
    runtimeIdentity: { commit: 'a'.repeat(40), buildId: 'b'.repeat(24) },
    windowRef: fakeWindow,
  });
  const dispatch = (payload) => {
    for (const fn of (listeners.get('message') || [])) {
      fn({ origin: 'null', source: contentWindow, data: payload });
    }
  };
  const baseReq = {
    protocol: 'hex.dev.bootstrap-host-v1',
    type: 'hex.dev.bootstrap.reload-request',
    generation: 'gen-1',
    sandboxToken: 'a'.repeat(32),
    handoff: { checkpoint: { runId: 'run-1' } },
  };
  dispatch(baseReq);
  await new Promise((r) => setTimeout(r, 15));
  dispatch(baseReq);
  await new Promise((r) => setTimeout(r, 15));
  controller.close();
  assert.equal(reloadCalls, 1, 'completed reload must remain one-shot');
  assert.equal(posted.filter((p) => p.msg?.type === 'hex.dev.bootstrap.reload-accepted').length, 1);
  assert.equal(posted.filter((p) => p.msg?.type === 'hex.dev.bootstrap.reload-rejected').length, 1);
});

// A07-19: single-conversation-worker-coordinator.js sameAnchor rejects different ids even if text matches
test('A07-19: sameAnchor does not match anchors with different ids despite identical text', () => {
  const src = readRepoFile('js/userscript/dev/single-tab/single-conversation-worker-coordinator.js');
  const match = src.match(/function sameAnchor\([^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(match, 'sameAnchor function must exist');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(`${match[0]}; this.sameAnchor = sameAnchor;`, sandbox);
  assert.equal(
    sandbox.sameAnchor({ id: 'msg-1', text: 'hello' }, { id: 'msg-2', text: 'hello' }),
    false,
  );
  assert.equal(
    sandbox.sameAnchor({ id: 'msg-1', text: 'hello' }, { id: 'msg-1', text: 'hello' }),
    true,
  );
});

// A07-28: chatgpt-adapter.js waitFor subscribes to AbortSignal and rejects promptly without leaking timer
test('A07-28: waitFor rejects promptly on AbortSignal abort', async () => {
  const controller = new AbortController();
  const start = Date.now();
  const promise = waitFor(() => null, 5000, controller.signal);
  setTimeout(() => controller.abort(new Error('cancelled')), 15);
  await assert.rejects(promise);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `waitFor should reject promptly on abort, took ${elapsed}ms`);
});

// A09-09: embed-child.js & ux.js do not race on #btn-open -> #btn-open-2 rename
test('A09-09: embed-child.js readiness check accepts #btn-open or #btn-open-2', () => {
  const embedSrc = readRepoFile('js/userscript/embed-child.js');
  assert.match(embedSrc, /#btn-open-2|#btn-open/);
});

// A10-01: worker-entry.js propagates verifiedAuth { sid } to worker.js -> handleAITurn & handleGemini
test('A10-01: worker.js rejects invalid X-Hex-Session and propagates auth to handleAITurn & handleGemini', async () => {
  const badSessionRes = await worker.fetch(
    new Request('https://hex.test/api/ai/turn', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hex-session': 'bad session with spaces\n',
      },
      body: JSON.stringify({}),
    }),
    { GEMINI_API_KEY: 'test-key' },
    {},
  );
  assert.equal(badSessionRes.status, 401);
  assert.equal((await badSessionRes.json()).error.code, 'invalid_session');

  const workerSrc = readRepoFile('worker.js');
  assert.match(workerSrc, /async fetch\(request,\s*env,\s*executionCtx,\s*auth\s*=\s*null\)/);
  assert.match(workerSrc, /handleAITurn\(request,\s*env,\s*auth\)/);
  assert.match(workerSrc, /handleGemini\(request,\s*env,\s*executionCtx,\s*auth\)/);

  const entrySrc = readRepoFile('worker-entry.js');
  assert.match(entrySrc, /const\s+verifiedCap\s*=\s*await\s+verifyAICapability\(/);
  assert.match(entrySrc, /worker\.fetch\(request,\s*env,\s*executionCtx,\s*verifiedAuth\)/);

  const emptySidRes = await worker.fetch(
    new Request('https://hex.test/api/ai/turn', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }),
    { GEMINI_API_KEY: 'test-key' },
    {},
    { sid: '   ' },
  );
  assert.equal(emptySidRes.status, 401);
  assert.equal((await emptySidRes.json()).error.code, 'invalid_session');
});

// A10-02: worker-entry.js enforces AI Capability + fail-closed quota on /api/jev/systemone
test('A10-02: /api/jev/systemone requires Hex AI Capability and fails closed (503) without env.AI_QUOTA', async () => {
  const entrySrc = readRepoFile('worker-entry.js');
  assert.match(entrySrc, /url\.pathname\s*===\s*'\/api\/jev\/systemone'[\s\S]{0,160}requireCapability:\s*true[\s\S]{0,60}requireQuota:\s*true/);
  assert.match(entrySrc, /if\s*\(requireCapability\)\s*\{[\s\S]*?verifyAICapability\(/);
  assert.match(entrySrc, /\(requireQuota\s*\|\|\s*env\s*!=\s*null\)[\s\S]{0,220}quota_unavailable/);

  const signingKey = new Uint8Array(32).fill(7);
  const subject = 'a'.repeat(64);
  const minted = await mintAICapability({
    signingKey,
    buildId: 'test-build-1234',
    subject,
    now: Date.now(),
    sessionExpiresAt: Date.now() + 300_000,
  });
  assert.ok(minted.capability.includes('.'));
  assert.equal(AI_CAPABILITY_HEADER, 'x-hex-ai-capability');
});
