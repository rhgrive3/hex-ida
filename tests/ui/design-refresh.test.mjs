/*
 * REG-UI-DESIGN: contracts of the visual layer that do not need a browser —
 * stylesheet order, browser chrome colour, readable contrast, graph titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import * as routing from '../../js/graph-routing.js';

const read = (p) => fs.readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

function palettes() {
  const css = read('css/tokens.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const parse = (block) => Object.fromEntries([...block.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-f]{6})\s*;/gi)].map((m) => [m[1], m[2].toLowerCase()]));
  const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), vars: parse(m[2]) })).filter((b) => b.vars['--ui-bg']);
  const light = blocks[0].vars;
  return { light, darks: blocks.slice(1).filter((b) => luminance(b.vars['--ui-bg']) < 0.2).map((b) => ({ ...light, ...b.vars })) };
}
function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('REG-UI-DESIGN-STACK: the visual layer loads after components and before the phone rules', () => {
  const css = read('css/ux.css');
  const at = (name) => css.indexOf(`./${name}`);
  assert.ok(at('theme.css') > at('components.css') && at('theme.css') > at('ai/message.css'));
  assert.ok(at('theme.css') < at('mobile.css'));
});

test('REG-UI-DESIGN-CHROME: the browser bar has the colour of the frame below it', () => {
  const html = read('index.html');
  // The file row right under it is the same ink in both themes.
  const ink = read('css/tokens.css').match(/--hex-ink:\s*(#[0-9a-f]{6})/i)?.[1].toLowerCase();
  assert.match(read('css/theme.css'), /\.titlebar \{ background: var\(--hex-ink\);/);
  const meta = [...html.matchAll(/<meta name="theme-color"[^>]*>/g)].map((m) => m[0]);
  const color = (scheme) => meta.find((m) => m.includes(scheme))?.match(/content="(#[0-9a-f]{6})"/i)?.[1].toLowerCase();
  assert.ok(ink);
  assert.equal(color('light'), ink);
  assert.equal(color('dark'), ink);
});

test('REG-UI-DESIGN-CONTRAST: body and secondary text stay readable on every surface (WCAG AA)', () => {
  const { light, darks } = palettes();
  for (const [name, p] of [['light', light], ...darks.map((d, i) => [`dark${i}`, d])]) {
    for (const ink of ['--ui-text', '--ui-text-muted']) {
      for (const surface of ['--ui-bg', '--ui-surface', '--ui-surface-2']) {
        assert.ok(p[ink] && p[surface], `${name} defines ${ink} and ${surface}`);
        const ratio = contrast(p[ink], p[surface]);
        assert.ok(ratio >= 4.5, `${name} ${ink} on ${surface}: ${ratio.toFixed(2)}`);
      }
    }
  }
});

test('REG-UI-DESIGN-CONTRAST: text on the ink frame stays readable (WCAG AA)', () => {
  const css = read('css/tokens.css');
  const token = (name) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))[1];
  for (const ink of ['hex-ink-text', 'hex-ink-muted', 'hex-signal']) {
    for (const surface of ['hex-ink', 'hex-ink-2', 'hex-ink-3']) {
      const ratio = contrast(token(ink), token(surface));
      assert.ok(ratio >= 4.5, `${ink} on ${surface}: ${ratio.toFixed(2)}`);
    }
  }
});

test('REG-UI-DESIGN-CONTRAST: a solid control is readable in both themes and on ink', () => {
  const css = read('css/tokens.css');
  const pairs = [...css.matchAll(/--hex-solid:\s*(#[0-9a-f]{6});\s*--hex-solid-text:\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]);
  assert.equal(pairs.length, 3, 'light, dark by preference, dark by choice');
  assert.deepEqual(pairs[1], pairs[2]);
  const token = (name) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))[1];
  for (const [fill, ink] of [...pairs, [token('hex-signal'), token('hex-ink')]]) assert.ok(contrast(ink, fill) >= 4.5, `${ink} on ${fill}`);
});

test('REG-UI-DESIGN-GRAPH-TITLE: Japanese graph titles are measured at their real width', () => {
  // 「ループの先頭」 is drawn two columns per character; counting it as one per
  // character cut the title off at the edge of its block.
  assert.equal(routing.textUnits?.('ループの先頭'), 12);
  assert.equal(routing.textUnits?.('0x100000458'), 11);
});


test('REG-NAV-KEYS: keep defaults; accept only unique, unmodified navigation letters', async () => {
  const { readNavBindings, changeNavBinding: set, navigationKey: read } = await import('../../js/ui/navigation-keys.js');
  const key = (k, prefs, flags = {}) => read({ key: k, ...flags }, prefs);
  for (const [k, action] of [['/', 'search'], ['g', 'search'], ['?', 'help'], ['h', '']]) {
    assert.equal(key(k), action);
  }
  for (const invalid of ['constructor', 'backspace', 'ctrl+r', 'n', '?', 'shift+e', '__proto__']) {
    assert.equal(set({}, 'help', invalid), null);
  }
  const one = set({}, 'help', 'h');
  assert.equal(key('h', one), 'help');
  assert.equal(key('?', one), '');
  assert.equal(set(one, 'settings', 'h'), null);
  assert.equal(set(one, 'invalid', 'l'), null);
  const two = set(one, 'settings', 'j');
  assert.equal(key('j', two), 'settings');
  for (const flags of [{ shiftKey: true }, { ctrlKey:true }, { metaKey:true }, { altKey:true },
    { isComposing:true }, { keyCode:229 }, { repeat:true }, { defaultPrevented:true }, { getModifierState: k => k === 'AltGraph' }]) {
    assert.equal(key('j', two, flags), '');
  }
  assert.equal(key('?', {}, { shiftKey:true }), 'help');
  const off = set(two, 'search', 'off');
  assert.equal(key('g', off), '');
  assert.equal(key('/', off), '');
  assert.equal(key('?', set(two, 'help', 'default')), 'help');
  assert.deepEqual(readNavBindings({ search:'o', help:'o', results:'r', bad:'h' }), { search:'o' });
  assert.deepEqual(readNavBindings(Object.create({ search:'off' })), {});
  assert.deepEqual(readNavBindings([]), {});
});


test('REG-NAV-KEYS: rejected storage leaves shortcuts and unrelated preferences unchanged', async () => {
  const { saveNavigationBinding: save } = await import('../../js/ui/navigation-keys.js');
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    let durable;
    let reject = false;
    Object.defineProperty(globalThis, 'localStorage', { configurable:true, value:{
      getItem() { return durable ? JSON.stringify(durable) : null; },
      setItem(_key, text) { if (reject) throw Error('quota'); durable = JSON.parse(text); },
    }});
    const prefs = { theme:'light' };
    assert.equal(await save(prefs, 'help', 'h'), 'saved');
    const expected = { theme:'light', navigationKeys:{help:'h'} };
    assert.deepEqual(durable, expected);
    reject = true;
    assert.equal(await save(prefs, 'help', 'k'), 'failed');
    assert.equal(await save(prefs, null), 'failed');
    assert.deepEqual(prefs, expected);
    assert.deepEqual(durable, expected);
    reject = false;
    durable.theme = 'dark'; // A different tab edited the theme after this App loaded.
    assert.equal(await save(prefs, null), 'saved');
    assert.deepEqual(durable, {theme:'dark'});
    assert.deepEqual(prefs, {theme:'light'});
  } finally {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  }
});


test('REG-NAV-KEYS: stale tabs merge different actions and recheck live collisions', async t => {
  const { saveNavigationBinding: save } = await import('../../js/ui/navigation-keys.js');
  let stored = JSON.stringify({theme:'dark'}), writes = 0;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, 'localStorage', { configurable:true, value:{
    getItem() { return stored; },
    setItem(_key, text) { stored = text; writes++; },
  }});
  const a = {}, b = {}, c = {};
  assert.equal(await save(a, 'help', 'h'), 'saved');
  assert.equal(await save(b, 'settings', 'j'), 'saved');
  assert.deepEqual(JSON.parse(stored), {theme:'dark', navigationKeys:{help:'h',settings:'j'}});
  assert.equal(await save(c, 'results', 'h'), 'unavailable');
  assert.deepEqual(c.navigationKeys, {help:'h',settings:'j'});
  assert.equal(writes, 2);
  assert.equal(await save(a, 'help', 'default'), 'saved');
  assert.deepEqual(JSON.parse(stored).navigationKeys, {settings:'j'});
  assert.equal(await save(c, null), 'saved');
  assert.deepEqual(JSON.parse(stored), {theme:'dark'});
  stored = '{invalid';
  assert.equal(await save(a, 'results', 'h'), 'failed');
  assert.equal(stored, '{invalid');
  assert.deepEqual(a.navigationKeys, {settings:'j'});
});

// REG-UI-SPLIT-CAPTURE: test actual component event handlers using a DOM double
// with the same capture-failure contract as a browser.
test('REG-UI-SPLIT-CAPTURE: invalid, competing and lost pointers cannot leave a stuck drag', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  class Element {
    constructor() {
      this.attrs = {}; this.dataset = {}; this.listeners = {}; this.children = [];
      this.style = { setProperty: (key, value) => { this.style[key] = value; }, removeProperty: key => delete this.style[key] };
      const values = new Set();
      this.classList = { add: value => values.add(value), remove: value => values.delete(value), contains: value => values.has(value) };
      this.clientWidth = 900; this.width = 300; this.capture = null;
    }
    setAttribute(key, value) { this.attrs[key] = value; }
    append(...nodes) { this.children.push(...nodes); }
    getBoundingClientRect() { return { width: this.width }; }
    addEventListener(type, listener) { (this.listeners[type] ??= new Set()).add(listener); }
    removeEventListener(type, listener) { this.listeners[type]?.delete(listener); }
    setPointerCapture(id) { if (id !== 9) throw new DOMException('inactive', 'NotFoundError'); this.capture = id; }
    hasPointerCapture(id) { return this.capture === id; }
    releasePointerCapture() { this.capture = null; }
    fire(type, id, clientX = 100) {
      for (const listener of [...(this.listeners[type] || [])]) listener({ type, pointerId: id, clientX, button: 0, preventDefault() {} });
    }
  }
  try {
    globalThis.document = { createElement: () => new Element() };
    const { createCodeSplit } = await import('../../js/ui/code-split.js');
    const content = new Element(), pane = new Element(), saved = [];
    const split = createCodeSplit({ content, text: (_ja, en) => en, onWidth: width => saved.push(width) });
    const divider = split.divider, resizing = () => content.classList.contains('is-resizing');
    split.open(pane);
    const { getFallbackCount } = await import('../../js/core/wasm-telemetry.js');
    const captureFailure = 'ui:code-split:set-pointer-capture-failed';
    const beforeCapture = getFallbackCount(captureFailure);
    assert.doesNotThrow(() => divider.fire('pointerdown', 8));
    assert.equal(getFallbackCount(captureFailure), beforeCapture + 1);
    assert.equal(resizing(), false);
    pane.width = 0;
    divider.fire('pointerdown', 9);
    assert.equal(divider.capture, null);
    pane.width = 300;
    divider.fire('pointerdown', 9);
    assert.equal(resizing(), true);
    divider.fire('pointermove', 8, 50);
    assert.equal(content.style['--asm-width'], undefined);
    divider.fire('pointermove', 9, 50);
    assert.equal(content.style['--asm-width'], '350px');
    divider.fire('pointerup', 8);
    assert.equal(resizing(), true);
    divider.capture = null;
    divider.fire('lostpointercapture', 9);
    assert.equal(resizing(), false);
    assert.equal(divider.listeners.pointermove.size, 0);
    assert.deepEqual(saved, [350]);
    divider.fire('pointerdown', 9);
    divider.fire('pointermove', 9, 80);
    divider.fire('pointerup', 9);
    assert.equal(divider.capture, null);
    assert.deepEqual(saved, [350, 320]);
    divider.fire('pointerdown', 9);
    split.destroy();
    assert.equal(divider.capture, null);
    assert.equal(resizing(), false);

    // A browser can lose the pointer between hasPointerCapture and release.
    // Even if release throws, the drag has already ended and diagnostics
    // retain the specific fallback rather than silently swallowing the error.
    const key = 'ui:code-split:release-pointer-capture-failed';
    const beforeFailure = getFallbackCount(key);
    divider.fire('pointerdown', 9);
    assert.equal(resizing(), true);
    divider.releasePointerCapture = () => { throw new DOMException('pointer expired', 'NotFoundError'); };
    assert.doesNotThrow(() => split.destroy());
    assert.equal(resizing(), false);
    assert.equal(divider.listeners.pointermove.size, 0);
    assert.equal(getFallbackCount(key), beforeFailure + 1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else delete globalThis.document;
  }
});
