import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function collectCssFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectCssFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(full);
  }
  return out.sort();
}

function createMockEventTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type);
      if (!set) return;
      set.delete(fn);
      if (set.size === 0) listeners.delete(type);
    },
    dispatchEvent(event) {
      const ev = typeof event === 'string' ? { type: event } : event;
      const set = listeners.get(ev.type);
      if (!set) return true;
      for (const fn of [...set]) fn(ev);
      return true;
    },
    listenerCount(type) {
      if (type) return listeners.get(type)?.size || 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}

function createMockDom() {
  class MockClassList {
    constructor(node) {
      this._node = node;
      this._set = new Set();
    }
    add(...names) {
      for (const n of names) if (n) this._set.add(n);
      this._node._className = [...this._set].join(' ');
    }
    remove(...names) {
      for (const n of names) this._set.delete(n);
      this._node._className = [...this._set].join(' ');
    }
    toggle(name, force) {
      const next = force === undefined ? !this._set.has(name) : Boolean(force);
      if (next) this._set.add(name);
      else this._set.delete(name);
      this._node._className = [...this._set].join(' ');
      return next;
    }
    contains(name) {
      return this._set.has(name);
    }
    _fromString(str) {
      this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
    }
  }

  class MockStyle {
    constructor() {
      this._props = new Map();
    }
    setProperty(name, value) {
      this._props.set(name, String(value));
    }
    getPropertyValue(name) {
      return this._props.get(name) ?? '';
    }
    removeProperty(name) {
      const prev = this._props.get(name) ?? '';
      this._props.delete(name);
      return prev;
    }
  }

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'div').toUpperCase();
      this.nodeType = 1;
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = new Map();
      this._events = createMockEventTarget();
      this.style = new MockStyle();
      this.dataset = {};
      this.value = '';
      this.hidden = false;
      this.id = '';
      this.type = '';
      this._textContent = '';
      this._className = '';
      this.classList = new MockClassList(this);
      this._rect = { top: 0, left: 0, right: 200, bottom: 44, width: 200, height: 44 };
    }
    get className() { return this._className; }
    set className(val) {
      this._className = String(val || '');
      this.classList._fromString(this._className);
    }
    get textContent() {
      if (this.childNodes.length === 0) return this._textContent;
      return this._textContent + this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val) {
      this._textContent = val == null ? '' : String(val);
      this.childNodes = [];
    }
    get children() { return this.childNodes; }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string') {
          const textNode = new MockElement('#text');
          textNode._textContent = n;
          textNode.parentNode = this;
          this.childNodes.push(textNode);
        } else {
          if (n.parentNode) n.remove();
          n.parentNode = this;
          this.childNodes.push(n);
        }
      }
    }
    appendChild(n) {
      this.append(n);
      return n;
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    contains(target) {
      if (target === this) return true;
      for (const c of this.childNodes) {
        if (c.contains(target)) return true;
      }
      return false;
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
      if (name === 'id') this.id = String(value);
      if (name === 'class') this.className = String(value);
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    addEventListener(type, fn, opts) { this._events.addEventListener(type, fn, opts); }
    removeEventListener(type, fn, opts) { this._events.removeEventListener(type, fn, opts); }
    dispatchEvent(event) { return this._events.dispatchEvent(event); }
    getBoundingClientRect() { return this._rect; }
    focus() {
      mockDocument.activeElement = this;
      this.dispatchEvent({ type: 'focus', target: this });
    }
    blur() {
      if (mockDocument.activeElement === this) mockDocument.activeElement = null;
      this.dispatchEvent({ type: 'blur', target: this });
    }
    select() {}
    scrollIntoView() {}
    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null;
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (cls ? c.classList.contains(cls) : c.tagName === selector.toUpperCase()) return c;
          const found = walk(c);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
  }

  const visualViewport = createMockEventTarget();
  visualViewport.height = 667;
  visualViewport.width = 375;
  visualViewport.offsetTop = 0;

  const mediaQuery = createMockEventTarget();
  mediaQuery.matches = true;

  const winEvents = createMockEventTarget();
  const docEvents = createMockEventTarget();

  const docEl = new MockElement('html');
  docEl.setAttribute('lang', 'en');

  const mockDocument = {
    documentElement: docEl,
    body: new MockElement('body'),
    activeElement: null,
    createElement(tag) { return new MockElement(tag); },
    createTextNode(str) {
      const n = new MockElement('#text');
      n._textContent = String(str);
      return n;
    },
    addEventListener: docEvents.addEventListener.bind(docEvents),
    removeEventListener: docEvents.removeEventListener.bind(docEvents),
    dispatchEvent: docEvents.dispatchEvent.bind(docEvents),
    _events: docEvents,
  };

  const mockWindow = {
    document: mockDocument,
    visualViewport,
    innerWidth: 375,
    innerHeight: 667,
    matchMedia: () => mediaQuery,
    addEventListener: winEvents.addEventListener.bind(winEvents),
    removeEventListener: winEvents.removeEventListener.bind(winEvents),
    dispatchEvent: winEvents.dispatchEvent.bind(winEvents),
    _events: winEvents,
  };

  return { mockWindow, mockDocument, visualViewport, mediaQuery, MockElement };
}

test('all css/**/*.css files avoid double-subtracting --ui-keyboard-inset from --ui-visual-height', () => {
  const cssFiles = collectCssFiles(path.join(ROOT, 'css'));
  assert.ok(cssFiles.length > 0, 'expected CSS files under css/');
  const relFiles = cssFiles.map((f) => path.relative(ROOT, f));
  assert.ok(relFiles.includes('css/mobile.css'), 'expected css/mobile.css in scan');
  assert.ok(relFiles.includes(path.join('css', 'ai', 'panel.css')), 'expected css/ai/panel.css in scan');

  const doubleSubtractRe = /calc\([^;]*var\(--ui-visual-height[^)]*\)[^;]*-\s*var\(--ui-keyboard-inset/;
  for (const file of cssFiles) {
    const css = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      css,
      doubleSubtractRe,
      `${path.relative(ROOT, file)} must not subtract --ui-keyboard-inset from --ui-visual-height`,
    );
  }
});

test('css/mobile.css protects landscape phones & iPads from input zoom and avoids phone keyboard-open double padding', () => {
  const css = fs.readFileSync(path.join(ROOT, 'css/mobile.css'), 'utf8');

  const coarseStart = css.indexOf('@media (max-width: 899px), (pointer: coarse)');
  assert.ok(coarseStart >= 0, 'expected @media (max-width: 899px), (pointer: coarse) block');
  const phoneStart = css.indexOf('@media (max-width: 599px)');
  assert.ok(phoneStart > coarseStart, 'expected @media (max-width: 599px) after coarse block');
  const coarseBlock = css.slice(coarseStart, phoneStart);

  for (const selector of [
    '.product-ui-ready .sheet input',
    '.product-ui-ready .sheet select',
    '.product-ui-ready .sheet textarea',
    '.product-ui-ready .class-tree-search-input',
  ]) {
    assert.ok(
      coarseBlock.includes(selector),
      `expected ${selector} inside @media (max-width: 899px), (pointer: coarse)`,
    );
  }
  assert.match(coarseBlock, /font-size:\s*max\(16px,\s*var\(--ui-font-md\)\)/);

  const baseKeyboardRuleIdx = css.indexOf('.product-ui-ready.ui-keyboard-open .ui-route-host { padding-bottom: calc(var(--ui-space-4) + var(--ui-keyboard-inset)); }');
  assert.ok(baseKeyboardRuleIdx >= 0, 'expected base keyboard-open .ui-route-host rule');
  const afterBase = css.slice(baseKeyboardRuleIdx);
  assert.match(
    afterBase,
    /@media\s*\(max-width:\s*599px\)\s*\{[\s\S]*?\.product-ui-ready\.ui-keyboard-open\s+\.ui-route-host\s*\{\s*padding-bottom:\s*var\(--ui-space-4\);\s*\}/,
    'expected @media (max-width: 599px) override after base rule setting padding-bottom: var(--ui-space-4)',
  );
});

test('installCommandCenter syncs --ui-omnibox-top dynamically, hides when scrolled off-screen, and removes all listeners on destroy', async () => {
  const { mockWindow, mockDocument, visualViewport, mediaQuery, MockElement } = createMockDom();

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevMatchMedia = globalThis.matchMedia;
  const prevUiRoot = globalThis.__HEX_UI_ROOT__;

  globalThis.window = mockWindow;
  globalThis.document = mockDocument;
  globalThis.matchMedia = mockWindow.matchMedia;
  globalThis.__HEX_UI_ROOT__ = mockDocument.documentElement;

  try {
    const { installCommandCenter } = await import('../js/ui/product-base.js');

    const host = new MockElement('div');
    const registeredActions = new Map();
    const actions = {
      register(name, fn) { registeredActions.set(name, fn); },
    };
    const router = { navigate() { return true; } };
    const app = {
      bookmarks: {
        list() {
          return [{ addr: 0x1000n, name: 'main', note: 'entry point' }];
        },
      },
      navigation: { entries: () => [] },
      store: { get: () => null },
    };

    const baseWinCount = mockWindow._events.listenerCount();
    const baseDocCount = mockDocument._events.listenerCount();
    const baseDocPointerDown = mockDocument._events.listenerCount('pointerdown');

    const cc = installCommandCenter(app, router, actions, host, () => null);
    const results = host.querySelector('.ui-command-results');
    assert.ok(results, 'expected .ui-command-results listbox inside command center');
    assert.equal(results.hidden, true, 'dropdown starts hidden');

    // Verify all 5 viewport/window listeners and document pointerdown are attached at setup
    assert.equal(mockWindow._events.listenerCount('resize'), 1);
    assert.equal(mockWindow._events.listenerCount('scroll'), 1);
    assert.equal(mockWindow._events.listenerCount('orientationchange'), 1);
    assert.equal(visualViewport.listenerCount('resize'), 1);
    assert.equal(visualViewport.listenerCount('scroll'), 1);
    assert.equal(mockDocument._events.listenerCount('pointerdown'), baseDocPointerDown + 1);

    // (a) Opening dropdown sets --ui-omnibox-top from input.getBoundingClientRect().bottom + 4
    cc.input._rect = { top: 40, left: 12, right: 320, bottom: 84.2, width: 308, height: 44.2 };
    cc.input.focus();
    assert.equal(results.hidden, false, 'focusing input with bookmarks opens dropdown');
    assert.equal(results.style.getPropertyValue('--ui-omnibox-top'), '89px');

    // (b) Firing visualViewport resize/scroll and window scroll/resize/orientationchange updates --ui-omnibox-top when open
    cc.input._rect = { top: 20, left: 12, right: 320, bottom: 60, width: 308, height: 40 };
    visualViewport.dispatchEvent('resize');
    assert.equal(results.style.getPropertyValue('--ui-omnibox-top'), '64px');

    cc.input._rect = { top: 10, left: 12, right: 320, bottom: 52.5, width: 308, height: 42.5 };
    visualViewport.dispatchEvent('scroll');
    assert.equal(results.style.getPropertyValue('--ui-omnibox-top'), '57px');

    cc.input._rect = { top: 6, left: 12, right: 320, bottom: 48, width: 308, height: 42 };
    mockWindow.dispatchEvent('scroll');
    assert.equal(results.style.getPropertyValue('--ui-omnibox-top'), '52px');

    cc.input._rect = { top: 14, left: 12, right: 320, bottom: 56, width: 308, height: 42 };
    mockWindow.dispatchEvent('orientationchange');
    assert.equal(results.style.getPropertyValue('--ui-omnibox-top'), '60px');

    // When closed, viewport/window events must NOT touch --ui-omnibox-top
    cc.input.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
    assert.equal(results.hidden, true, 'Escape hides open dropdown');

    cc.input._rect = { top: 100, left: 12, right: 320, bottom: 140, width: 308, height: 40 };
    visualViewport.dispatchEvent('resize');
    visualViewport.dispatchEvent('scroll');
    mockWindow.dispatchEvent('scroll');
    mockWindow.dispatchEvent('resize');
    mockWindow.dispatchEvent('orientationchange');
    assert.equal(
      results.style.getPropertyValue('--ui-omnibox-top'),
      '60px',
      'closed dropdown must not update --ui-omnibox-top on viewport/window events',
    );

    // (c) Scrolling rect.bottom <= 0 hides the dropdown instead of leaving stale coordinates
    cc.input._rect = { top: 40, left: 12, right: 320, bottom: 80, width: 308, height: 40 };
    cc.input.focus();
    assert.equal(results.hidden, false);
    assert.equal(results.style.getPropertyValue('--ui-omnibox-top'), '84px');

    cc.input._rect = { top: -44, left: 12, right: 320, bottom: 0, width: 308, height: 44 };
    mockWindow.dispatchEvent('scroll');
    assert.equal(results.hidden, true, 'rect.bottom === 0 must hide dropdown');
    assert.equal(cc.input.getAttribute('aria-expanded'), 'false');

    // Also verify negative rect.bottom via visualViewport scroll
    cc.input._rect = { top: 30, left: 12, right: 320, bottom: 70, width: 308, height: 40 };
    cc.input.focus();
    assert.equal(results.hidden, false);
    cc.input._rect = { top: -60, left: 12, right: 320, bottom: -16, width: 308, height: 44 };
    visualViewport.dispatchEvent('scroll');
    assert.equal(results.hidden, true, 'negative rect.bottom must hide dropdown');

    // (d) destroy() removes ALL registered window, visualViewport, document, and matchMedia listeners
    // Even if window.visualViewport is replaced before destroy(), the captured instance is cleaned up.
    mockWindow.visualViewport = createMockEventTarget();
    cc.destroy();

    assert.equal(mockWindow._events.listenerCount(), baseWinCount, 'zero leaked window listeners');
    assert.equal(visualViewport.listenerCount(), 0, 'zero leaked visualViewport listeners');
    assert.equal(mockDocument._events.listenerCount(), baseDocCount, 'zero leaked document listeners');
    assert.equal(mockDocument._events.listenerCount('pointerdown'), baseDocPointerDown, 'zero leaked pointerdown listener');
    assert.equal(mediaQuery.listenerCount(), 0, 'zero leaked matchMedia listeners');
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.matchMedia = prevMatchMedia;
    if (prevUiRoot === undefined) delete globalThis.__HEX_UI_ROOT__;
    else globalThis.__HEX_UI_ROOT__ = prevUiRoot;
  }
});
