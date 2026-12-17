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
import { setLang, lang as getLang } from '../js/i18n.js';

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
  const prevDoc = globalThis.document;
  const prevLang = getLang();
  globalThis.document = { body: fakeEl('body'), createElement: (tag) => fakeEl(tag), querySelector: () => null };
  const app = Object.create(App.prototype);
  app.dom = {};
  const state = { fileInfo: { name: 'prog.elf' }, symbolsReady: true };
  app.store = { get: (k) => state[k], set: (p) => Object.assign(state, p) };
  try { return await fn(app); } finally {
    clearTimeout(app._autoHudHideTimer);
    clearTimeout(app._autoHudPrepareTimer);
    globalThis.document = prevDoc;
    setLang(prevLang);
  }
}

test('REG-UI-AUTO-HUD-DISMISS: tapping a finished card hides it for that result', async () => {
  await withApp((app) => {
    setLang('en');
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
  await withApp((app) => {
    setLang('en');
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

test('REG-UI-AUTO-HUD-DISMISS: keyboard dismissal, preparing cleanup, and lang restoration', async () => {
  const prevLang = getLang();
  setLang('en');
  try {
    await withApp((app) => {
      app._renderAutoAnalysisStatus(staged('done'));
      const card = app.dom.stAuto;
      assert.equal(card.getAttribute('tabindex'), '0');
      const keydown = card.listeners.get('keydown');
      assert.equal(typeof keydown, 'function');
      let prevented = false;
      keydown({ key: 'Escape', target: card, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      assert.equal(card.hidden, true);

      // New generation resets dismissal; preparing state clears title & tabindex.
      app._renderAutoAnalysisStatus({ ...staged('done'), generation: 2 });
      assert.equal(card.hidden, false);
      assert.equal(card.getAttribute('title'), 'Tap to dismiss');
      app.store.set({ symbolsReady: false });
      app._renderAutoAnalysisStatus(null);
      assert.equal(card.getAttribute('title'), null);
      assert.equal(card.getAttribute('tabindex'), null);
    });
  } finally {
    setLang(prevLang);
  }
});

test('REG-UI-AUTO-HUD-DISMISS: runtime auto-hide timers (2500ms done / 3500ms cancelled), cancelled tap dismiss, and generation race', async () => {
  await withApp((app) => {
    setLang('en');
    const origSet = globalThis.setTimeout;
    const origClear = globalThis.clearTimeout;
    const timers = [];
    let nextId = 1;
    globalThis.setTimeout = (fn, delay) => {
      const id = nextId++;
      timers.push({ id, fn, delay, cleared: false });
      return { id, unref() {} };
    };
    globalThis.clearTimeout = (handle) => {
      const id = typeof handle === 'object' && handle ? handle.id : handle;
      const rec = timers.find((t) => t.id === id);
      if (rec) rec.cleared = true;
    };
    try {
      app._renderAutoAnalysisStatus(staged('done'));
      assert.equal(timers.length, 1);
      assert.equal(timers[0].delay, 2500);
      const cancelledStaged = (gen) => ({
        ...staged('aborted'),
        generation: gen,
        cancelled: true,
        staged: { ...staged('aborted').staged, status: 'aborted' },
      });
      // New generation with cancelled state clears the old done timer and schedules 3500ms.
      app._renderAutoAnalysisStatus(cancelledStaged(2));
      assert.equal(timers[0].cleared, true);
      assert.equal(timers.length, 2);
      assert.equal(timers[1].delay, 3500);
      assert.equal(app.dom.stAuto.hidden, false);
      // Stale timer callback must not hide the newer generation card.
      timers[0].fn();
      assert.equal(app.dom.stAuto.hidden, false);
      // Active timer callback hides the card.
      timers[1].fn();
      assert.equal(app.dom.stAuto.hidden, true);
      // Cancelled card can also be dismissed by tap.
      app._renderAutoAnalysisStatus(cancelledStaged(3));
      assert.equal(app.dom.stAuto.hidden, false);
      app.dom.stAuto.listeners.get('click')({ target: app.dom.stAuto });
      assert.equal(app.dom.stAuto.hidden, true);
    } finally {
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
    }
  });
});

test('REG-UI-AUTO-HUD-DISMISS (U13): capture guard excludes visible finished HUD keys and wrap stops propagation without swallowing modifiers', async () => {
  await withApp((app) => {
    setLang('en');
    app._renderAutoAnalysisStatus(staged('done'));
    const card = app.dom.stAuto;
    const keydown = card.listeners.get('keydown');
    // Modifier combos must not dismiss the card.
    let prevented = false;
    let stopped = false;
    keydown({ key: 'Enter', metaKey: true, target: card, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    assert.equal(card.hidden, false);
    assert.equal(prevented, false);
    assert.equal(stopped, false);

    // Plain Space dismisses, prevents default, stops propagation, and cleans up tabindex/title.
    keydown({ key: ' ', target: card, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    assert.equal(card.hidden, true);
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(card.getAttribute('tabindex'), null);
    assert.equal(card.getAttribute('title'), null);
  });

  // Verify the document-level capture shortcut handler skips Escape/Space/Enter
  // for visible finished/cancelled HUD cards before Escape->goBack or Space->view-switch runs.
  const pb = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  const guardIdx = pb.indexOf('.auto-hud:not([hidden])[data-state="done"]');
  const escapeIdx = pb.indexOf("if (event.key === 'Escape' && !hasOverlay");
  assert.ok(guardIdx > 0, 'capture guard for visible finished HUD must exist');
  assert.ok(escapeIdx > guardIdx, 'HUD capture guard must run before Escape navigation shortcut');
});
