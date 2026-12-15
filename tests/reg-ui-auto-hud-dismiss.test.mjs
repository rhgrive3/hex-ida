// REG-UI-AUTO-HUD-DISMISS: on an iPhone-sized viewport, opening prog.elf left
// the finished auto-analysis card ("Auto-analysis done · Names 13 / 13") over
// the code listing for 5 s with no way to close it. Expected: a finished card
// hides on tap (and stays hidden for that result), a running card ignores taps,
// Stop still cancels, the finished card auto-hides sooner, and on phones the
// finished card is a single compact line.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { App } from '../js/app.js';
import { setLang } from '../js/i18n.js';

function fakeEl(tag = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tag.toUpperCase(), id: '', className: '', type: '', hidden: false,
    textContent: '', dataset: {}, style: {}, children: [], parentElement: null, listeners,
    classList: { contains: (c) => String(el.className).split(/\s+/).includes(c) },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    append(...nodes) { for (const n of nodes) { if (typeof n === 'object') { n.parentElement = el; el.children.push(n); } } },
    appendChild(n) { n.parentElement = el; el.children.push(n); return n; },
    replaceChildren(...nodes) { el.children = []; el.append(...nodes); },
    addEventListener(type, fn) { listeners.set(type, fn); },
    remove() {},
  };
  return el;
}

function staged(status) {
  const st = status === 'done' ? 'done' : status;
  const base = { status: st, completed: 13, total: 13 };
  return {
    binaryKey: 'k', generation: 1,
    staged: {
      status, activeStage: status === 'running' ? 'names' : null, restoredFromCache: false,
      stages: { names: { ...base }, strings: { status: st }, callgraph: { status: st }, goals: { status: st } },
    },
  };
}

async function withApp(fn) {
  const prev = globalThis.document;
  globalThis.document = { body: fakeEl('body'), createElement: (tag) => fakeEl(tag), querySelector: () => null };
  const app = Object.create(App.prototype);
  app.dom = {};
  const state = { fileInfo: { name: 'prog.elf' }, symbolsReady: true };
  app.store = { get: (k) => state[k], set: (p) => Object.assign(state, p) };
  try { return await fn(app); } finally {
    clearTimeout(app._autoHudHideTimer);
    clearTimeout(app._autoHudPrepareTimer);
    globalThis.document = prev;
  }
}

test('REG-UI-AUTO-HUD-DISMISS: tapping a finished card hides it for that result', async () => {
  setLang('en');
  await withApp((app) => {
    app._renderAutoAnalysisStatus(staged('done'));
    const card = app.dom.stAuto;
    assert.equal(card.hidden, false);
    assert.equal(card.getAttribute('title'), 'Tap to dismiss');
    const click = card.listeners.get('click');
    assert.equal(typeof click, 'function', 'the card must react to taps');
    click({ target: card });
    assert.equal(card.hidden, true);
    assert.equal(app._autoHudHideTimer, null);
    app._renderAutoAnalysisStatus(staged('done'));
    assert.equal(card.hidden, true, 'the dismissed result must not pop up again');
  });
});

test('REG-UI-AUTO-HUD-DISMISS: a running card ignores taps and Stop still cancels', async () => {
  setLang('en');
  await withApp((app) => {
    let cancelled = 0;
    app.cancelBackgroundAutoAnalysis = () => { cancelled += 1; return true; };
    app._renderAutoAnalysisStatus(staged('running'));
    const card = app.dom.stAuto;
    assert.equal(card.hidden, false);
    assert.equal(card.getAttribute('title'), null);
    card.listeners.get('click')({ target: card });
    assert.equal(card.hidden, false, 'progress must stay visible while running');
    const stop = app.dom.stAutoCancel;
    card.listeners.get('click')({ target: stop });
    stop.listeners.get('click')();
    assert.equal(cancelled, 1);
    assert.equal(card.hidden, false);
  });
});

test('REG-UI-AUTO-HUD-DISMISS: finished card auto-hides sooner and is compact on phones', () => {
  const src = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(src, /\}, model\.done \? 2500 : 3500\);/);
  const css = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  const phone = css.slice(css.indexOf('@media (max-width: 899px) {\n  .auto-hud { --auto-hud-bottom: 76px;'));
  const block = phone.slice(0, phone.indexOf('\n}\n'));
  assert.match(block, /\.auto-hud\[data-state="done"\] \.auto-hud-steps/);
  assert.match(block, /\.auto-hud\[data-state="done"\] \.auto-hud-bar/);
  assert.match(block, /display: none;/);
});
