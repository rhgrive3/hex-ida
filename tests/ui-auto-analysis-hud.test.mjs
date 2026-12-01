// Regression: the background auto-analysis indicator must be visible on every
// route. It used to live inside the legacy status bar, which the product UI
// pushes below the viewport, so users saw no progress during auto-analysis.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { App } from '../js/app.js';
import { setLang } from '../js/i18n.js';

function fakeEl(tag = 'div') {
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(), id: '', className: '', type: '', hidden: false,
    textContent: '', dataset: {}, style: {}, children: [], parentElement: null,
    classList: { contains: (c) => String(el.className).split(/\s+/).includes(c) },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    append(...nodes) { for (const n of nodes) { if (typeof n === 'object') { n.parentElement = el; el.children.push(n); } } },
    appendChild(n) { n.parentElement = el; el.children.push(n); return n; },
    replaceChildren(...nodes) { el.children = []; el.append(...nodes); },
    addEventListener() {},
    remove() { if (el.parentElement) el.parentElement.children = el.parentElement.children.filter((c) => c !== el); },
  };
  return el;
}

function makeStore(values) {
  const state = { ...values };
  return { get: (k) => state[k], set: (patch) => Object.assign(state, patch) };
}

function staged(status, stages = {}, activeStage = null) {
  const base = { status: 'idle', completed: 0, total: 0 };
  return {
    binaryKey: 'k', generation: 1,
    staged: {
      status, activeStage, restoredFromCache: false,
      stages: { names: { ...base }, strings: { ...base }, callgraph: { ...base }, goals: { ...base }, ...stages },
    },
  };
}

function withDocument(fn) {
  const prev = globalThis.document;
  const body = fakeEl('body');
  globalThis.document = { body, createElement: (tag) => fakeEl(tag), querySelector: () => null };
  try { return fn(body); } finally { globalThis.document = prev; }
}

function makeApp(storeValues) {
  const app = Object.create(App.prototype);
  app.dom = {};
  app.store = makeStore(storeValues);
  return app;
}

test('auto-analysis card mounts on <body> (not the hidden status bar) and shows stage progress', () => {
  setLang('ja');
  withDocument((body) => {
    const app = makeApp({ fileInfo: { name: 'x' }, symbolsReady: true });
    const model = app._renderAutoAnalysisStatus(staged('running', {
      names: { status: 'running', completed: 50, total: 100 },
    }, 'names'));
    assert.equal(model.running, true);
    assert.ok(body.children.includes(app.dom.stAuto), 'card must be a child of <body>');
    assert.ok(app.dom.stAuto.classList.contains('auto-hud'));
    assert.equal(app.dom.stAuto.hidden, false);
    assert.equal(app.dom.stAuto.dataset.state, 'running');
    assert.equal(app.dom.stAutoText.textContent, '名前 50 / 100');
    assert.equal(app.dom.stAutoCancel.hidden, false, 'Stop must be offered while running');
    assert.equal(app.dom.stAutoSteps.children.length, 4);
    assert.deepEqual(app.dom.stAutoSteps.children.map((li) => li.dataset.status), ['running', 'idle', 'idle', 'idle']);
    // names half done → 0.5 of 1 stage out of 4 → 13%
    assert.equal(app.dom.stAutoFill.style.width, '13%');
  });
});

test('auto-analysis card shows a preparing state while functions are still being found', () => {
  setLang('ja');
  withDocument(() => {
    const app = makeApp({ fileInfo: { name: 'x' }, symbolsReady: false, fileLoading: false });
    app._renderAutoAnalysisStatus(staged('idle'));
    assert.equal(app.dom.stAuto.hidden, false, 'no silent gap before staged analysis starts');
    assert.equal(app.dom.stAuto.dataset.stage, 'prepare');
    assert.equal(app.dom.stAutoText.textContent, '関数を探しています…');
    assert.equal(app.dom.stAutoCancel.hidden, true);
    clearTimeout(app._autoHudPrepareTimer);
  });
});

test('auto-analysis card stays hidden without a file and while the file is still loading', () => {
  setLang('ja');
  withDocument(() => {
    const none = makeApp({ fileInfo: null, symbolsReady: false });
    none._renderAutoAnalysisStatus(staged('running', { names: { status: 'running', completed: 1, total: 2 } }, 'names'));
    assert.equal(none.dom.stAuto.hidden, true);
    const loading = makeApp({ fileInfo: { name: 'x' }, symbolsReady: false, fileLoading: true });
    loading._renderAutoAnalysisStatus(staged('idle'));
    assert.equal(loading.dom.stAuto.hidden, true);
  });
});

test('finished auto-analysis is shown, then hidden for good for the same result', async () => {
  setLang('ja');
  await withDocument(async () => {
    const app = makeApp({ fileInfo: { name: 'x' }, symbolsReady: true });
    const done = staged('done', {
      names: { status: 'done', completed: 3, total: 4 }, strings: { status: 'done' },
      callgraph: { status: 'done' }, goals: { status: 'done' },
    });
    app._renderAutoAnalysisStatus(done);
    assert.equal(app.dom.stAuto.hidden, false);
    assert.equal(app.dom.stAuto.dataset.state, 'done');
    assert.equal(app.dom.stAutoFill.style.width, '100%');
    assert.ok(app._autoHudHideTimer, 'a hide timer must be armed');
    // Simulate the timer firing, then a later re-render of the same result.
    clearTimeout(app._autoHudHideTimer);
    app._autoHudHideTimer = null;
    app._autoHudHiddenKey = 'k:1:done';
    app.dom.stAuto.hidden = true;
    app._renderAutoAnalysisStatus(done);
    assert.equal(app.dom.stAuto.hidden, true, 'the same finished result must not pop up again');
  });
});

test('auto-analysis card CSS is fixed-position, clears the bottom nav, sits under sheet backdrops', () => {
  const css = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  const block = css.slice(css.indexOf('.auto-hud {'), css.indexOf('.auto-hud[hidden]'));
  assert.match(block, /position:\s*fixed;/);
  assert.match(block, /z-index:\s*calc\(var\(--z-backdrop, 50\) - 5\);/);
  assert.match(css, /@media \(max-width: 899px\) \{\s*\.auto-hud \{ --auto-hud-bottom: 76px;/);
  assert.match(css, /\.auto-hud\[hidden\] \{ display: none; \}/);
  assert.match(css, /prefers-reduced-motion: reduce\)[\s\S]*?\.auto-hud \{ animation: none; \}/);
});

test('whole-app analysis (class tree build) maps worker phases onto 6 ordered steps', async () => {
  const { analysisStepIndex } = await import('../js/ui/panels/investigation.js');
  const order = ['strings', 'program', 'features', 'map', 'shapes', 'goals', 'pinpoint', 'notable', 'deep'];
  const idx = order.map(analysisStepIndex);
  assert.deepEqual(idx, [0, 1, 2, 2, 2, 3, 4, 5, 5]);
  for (let i = 1; i < idx.length; i++) assert.ok(idx[i] >= idx[i - 1], 'steps must never go backwards');
  assert.equal(analysisStepIndex('done'), 6);
  assert.equal(analysisStepIndex('something-else'), -1);
});
