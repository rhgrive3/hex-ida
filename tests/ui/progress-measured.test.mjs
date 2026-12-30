// REG-PROGRESS-MEASURED: a bar that waits may only show work that was counted.
// Before: the opening card had a bar that slid from side to side for as long as
// the file took, and a background step without any number stood at 5%.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as ui from '../../js/ui.js';
import { App, openFailureText } from '../../js/app.js';
import { Backend } from '../../js/backend.js';
import { setLang, warningEffectText } from '../../js/i18n.js';
import { formatStagedAutoAnalysisStatus } from '../../js/ui/v6-workbench-bridge.js';

const css = fs.readFileSync(new URL('../../css/screens/progress.css', import.meta.url), 'utf8');

function track() {
  const attrs = new Map();
  const fill = () => ({ style: {}, cloneNode: () => fill(), replaceWith(next) { node.firstElementChild = next; } });
  const node = {
    dataset: {}, firstElementChild: null,
    setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k), getAttribute: (k) => attrs.get(k) ?? null,
  };
  node.firstElementChild = fill();
  return node;
}
const shown = (node) => Number(/scaleX\((.+)\)/.exec(node.firstElementChild.style.transform || '')?.[1] ?? 0);

test('a fraction exists only for a finite, counted total', () => {
  for (const sample of [null, undefined, {}, { done: 1 }, { total: 5 }, { done: 1, total: 0 }, { done: Infinity, total: 2 },
    { done: 1, total: Infinity }, { done: -1, total: 2 }, { done: 'x', total: 2 }, { done: null, total: 2 }]) {
    assert.equal(ui.measuredFraction(sample), null, JSON.stringify(sample));
  }
  assert.equal(ui.measuredFraction({ done: 0, total: 4 }), 0);
  assert.equal(ui.measuredFraction({ done: 3, total: 4 }), 0.75);
  assert.equal(ui.measuredFraction({ done: 9, total: 4 }), 1);
});

test('the bar equals the last measured value, never passes it and never goes back in a phase', () => {
  const node = track();
  const bar = ui.measuredBar(node);
  let best = 0;
  for (const done of [0, 1, 4, 3, 7, 2, 10]) {
    bar.show('read', { done, total: 10 });
    best = Math.max(best, done / 10);
    assert.equal(shown(node), best);
    assert.equal(node.getAttribute('aria-valuenow'), String(Math.floor(best * 100)));
  }
  bar.show('structure');
  assert.equal(node.dataset.measured, 'false', 'a step that nobody counts has no bar');
  assert.equal(shown(node), 0);
  assert.equal(node.getAttribute('aria-valuenow'), null);
  bar.show('second', { done: 1, total: 4 });
  assert.equal(shown(node), 0.25, 'a new phase starts from its own first value');
});

function appWithLoading() {
  const app = Object.create(App.prototype);
  const node = track();
  app.store = { get: (key) => key === 'fileLoading' };
  app.dom = { loading: { hidden: true, dataset: {} }, loadingText: {}, loadingStep: {}, loadingMeta: {}, loadingTrack: node };
  return { app, node };
}

test('time alone does not move the opening bar', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  setLang('ja');
  const { app, node } = appWithLoading();
  app.setBusy(true, 'x を開いています');
  assert.equal(app.dom.loading.dataset.kind, 'open');
  assert.equal(node.dataset.measured, 'false');
  t.mock.timers.tick(20000);
  assert.equal(node.dataset.measured, 'false', 'waiting is not progress');
  app._showOpenProgress({ phase: 'read', done: 1 << 20, total: 4 << 20 });
  assert.equal(shown(node), 0.25);
  assert.match(app.dom.loadingStep.textContent, /1\.00 MB \/ 4\.00 MB/);
  t.mock.timers.tick(60000);
  assert.equal(shown(node), 0.25);
  assert.match(app.dom.loadingMeta.textContent, /80/, 'the seconds go on, the bar does not');
  // The parser already runs: its report must not hide the counted read.
  app._showOpenProgress({ phase: 'structure' });
  assert.equal(shown(node), 0.25);
  app._showOpenProgress({ phase: 'read', done: 4 << 20, total: 4 << 20 });
  assert.equal(node.dataset.measured, 'false', 'the parsing step has no number, so no bar');
  assert.equal(app.dom.loadingStep.textContent, 'ファイルの構造を調べています');
  app.setBusy(false);
  assert.equal(app.dom.loading.hidden, true);
});

test('copying rows shows the counted rows on the small plate', () => {
  const { app, node } = appWithLoading();
  app.store = { get: () => false };
  app.setBusy(true, 'copy', { done: 30, total: 120 });
  assert.equal(app.dom.loading.dataset.kind, 'work');
  assert.equal(shown(node), 0.25);
  app.setBusy(false);
});

test('the backend reports the bytes it has really read', async () => {
  const size = 5 * 1024 * 1024 + 17;
  const file = new File([new Uint8Array(size)], 'x');
  const seen = [];
  const flight = Backend.prototype._startBinaryIdentity.call(
    { gen: 1, _yieldForInteractive: async () => {}, isInteractiveBusy: () => false }, file, undefined, (p) => seen.push([p.bytesRead, p.totalBytes]),
  );
  await flight.promise;
  assert.ok(seen.length >= 5, `one report for each chunk: ${JSON.stringify(seen)}`);
  assert.deepEqual(seen.at(-1), [size, size]);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i][0] >= seen[i - 1][0] && seen[i][0] <= size);
});

test('no waiting bar is animated in a loop', () => {
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (/track > i|hud-bar > i/.test(selector)) assert.doesNotMatch(body, /animation:(?!\s*none)/, selector);
  }
  assert.match(css, /\.loading \.loading-track > i \{[^}]*animation: none/);
  assert.match(css, /\.auto-hud \.auto-hud-bar > i \{[^}]*animation: none/);
  assert.match(css, /\.progress\.is-indeterminate \{ visibility: hidden; \}/);
});

const run = (stages, extra = {}) => ({ binaryKey: 'k', generation: 1, staged: { status: 'running', activeStage: null, stages, ...extra } });

// REG-HUD-OVERVIEW: for seconds after the last step the line still said 「読み始める関数を選択中…」.
test('the background line names what runs now', () => {
  const done = { status: 'done' };
  const at = (extra) => formatStagedAutoAnalysisStatus(run({ names: done, strings: done, callgraph: done, goals: done }, extra), { lang: 'ja' });
  assert.equal(at({ overviewRunning: true, activeStage: 'goals' }).label, '概要を作成中');
  const strings = formatStagedAutoAnalysisStatus(run({ names: done, strings: { status: 'running' }, callgraph: { status: 'idle' }, goals: { status: 'idle' } }, { activeStage: 'strings' }), { lang: 'ja' });
  assert.deepEqual([strings.label, strings.step, strings.steps], ['文字列を確認中', 2, 4]);
});

// REG-CAVEAT-ONCE: the first line says what it means; the parser's words stay in the details.
test('known caveats have a plain effect', () => {
  setLang('ja');
  assert.equal(warningEffectText('compact unwind: compressed page 15 encoding array overlaps its entry array'), '一覧に漏れがあり得ます。');
  assert.equal(warningEffectText('something new'), '');
});

// REG-OPEN-FAILURE-COPY: a parser's exception was the body of the dialog.
test('a failed open says what to do, not what the parser threw', (t) => {
  setLang('ja');
  const log = t.mock.method(console, 'error', () => {});
  const text = openFailureText('LC_SEGMENT_64 cmdsize 72 exceeds sizeofcmds');
  assert.doesNotMatch(text, /LC_SEGMENT/);
  assert.match(text, /もう一度開いてください/);
  assert.equal(log.mock.callCount(), 1, 'the reason is still in the console');
  assert.match(openFailureText('NotReadableError'), /iCloud/);
});

// REG-HUD-STEPS-LEAVE: the 2.5 s of a finished line ended while its steps were
// open. Closing them left 「解析が完了しました」 over the page until the next file.
test('a finished line whose steps were open still leaves after they are closed', (t) => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: {} });
  t.after(() => { if (before) Object.defineProperty(globalThis, 'document', before); else delete globalThis.document; });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  setLang('ja');
  const done = { status: 'done' };
  const attrs = new Map();
  const wrap = { hidden: false, dataset: {}, setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k), contains: () => false };
  const app = Object.create(App.prototype);
  const state = { fileInfo: { name: 'x' }, symbolsReady: true };
  app.store = { get: (key) => state[key], set: (patch) => Object.assign(state, patch) };
  app.dom = { stAuto: wrap };
  app._ensureAutoAnalysisStatusDom = () => wrap;
  app.getAutoAnalysisState = () => run({ names: done, strings: done, callgraph: done, goals: done }, { status: 'done' });
  app._renderAutoAnalysisStatus();
  app._toggleAutoHudSteps(true);
  t.mock.timers.tick(10_000);
  assert.equal(wrap.hidden, false, 'it does not go while the reader looks at the steps');
  app._toggleAutoHudSteps(false);
  assert.equal(wrap.hidden, false);
  t.mock.timers.tick(10_000);
  assert.equal(wrap.hidden, true);
});

// REG-OPEN-ONE-CUT: the class that keeps the opening screen is on <html>, which
// outlives the app. dispose() stopped the timer that takes it off.
test('the opening screen is let go when the app is disposed while it holds it', () => {
  const classes = new Set();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true,
    value: { documentElement: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } } } });
  try {
    const { app } = appWithLoading();
    app.dom.loading.dataset.kind = 'open';
    app.holdOpening(() => false);
    assert.deepEqual([...classes], ['is-landing']);
    try { app.dispose(); } catch { /* this stand-in has none of the other parts */ }
    assert.deepEqual([...classes], []);
  } finally { if (before) Object.defineProperty(globalThis, 'document', before); else delete globalThis.document; }
});
