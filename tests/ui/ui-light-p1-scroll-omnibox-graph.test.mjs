// UI lightness package P1: smooth listing scroll, snappy omnibox, usable flow graph.
//
// 1. The address bar's update() runs on every listing scroll frame. It used to
//    re-measure the bar (scrollWidth) right after writing the address and the
//    function label, forcing a synchronous layout per frame; the
//    ResizeObserver on the bar and its children now carries that.
// 2. CodeViewer._paintBase recomputed the 解説 note (instructionNote →
//    brief/explain) for every visible row on every frame; it is now cached
//    per pooled row and recomputed only when an input changes.
// 3. The omnibox cleared its results on every keystroke (blink) and measured
//    the input right after rebuilding the list; results stay up (stale, not
//    keyboard-actionable) until the refresh and the input is measured only
//    when the list opens or the viewport moves.
// 4. Flow/call graphs: the zoom bar sticks to the visible corner (it scrolled
//    away after a pinch/pan), the graph opens at a readable zoom on its entry
//    block instead of an unreadable fit, vertical swipes/wheel pass to the
//    page when the graph fits vertically, and the view is restored when the
//    same graph is shown again (← 戻る).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bindAddrbarOverflow } from '../../js/ui/product-base.js';
import { CodeViewer } from '../../js/viewer.js';
import { renderGraph, GRAPH_READABLE_SCALE } from '../../js/graphview-base.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ── 1. address bar ─────────────────────────────────────────────── */

test('P1-1: bindAddrbarOverflow reports whether a ResizeObserver tracks the bar content', () => {
  const bar = () => ({ clientWidth: 300, scrollWidth: 300, scrollLeft: 0, dataset: {}, children: [{}, {}], addEventListener() {}, removeEventListener() {} });
  class RO { observe() {} disconnect() {} }
  assert.equal(bindAddrbarOverflow(bar(), { ResizeObserverImpl: RO, win: null }).tracksContent, true);
  const win = { addEventListener() {}, removeEventListener() {} };
  assert.equal(bindAddrbarOverflow(bar(), { ResizeObserverImpl: null, win }).tracksContent, false);
});

test('P1-1: the per-frame address-bar update() does not re-measure the bar when the observer tracks it', () => {
  const src = readText('js/ui/product-base.js');
  const start = src.indexOf('  const update = () => {', src.indexOf('function installAddressBar('));
  const end = src.indexOf('  const scheduleUpdate = ', start);
  assert.ok(start > 0 && end > start, 'installAddressBar update() not found');
  const body = src.slice(start, end);
  const calls = body.match(/[^\n]*syncAddrbarOverflow\(\)[^\n]*/g) || [];
  assert.ok(calls.length > 0, 'update() keeps a fallback re-measure without a ResizeObserver');
  for (const line of calls) {
    assert.match(line, /if \(!addrbarOverflowTracksContent\) syncAddrbarOverflow\(\)/, `unguarded per-frame layout read: ${line.trim()}`);
  }
  // Unchanged text is not rewritten (textContent always replaces the node and dirties layout).
  assert.match(body, /if \(cur\.textContent !== addrText\) cur\.textContent = addrText;/);
  assert.match(body, /if \(fn\.textContent !== fnText\) fn\.textContent = fnText;/);
});

/* ── 2. viewer 解説 note cache ─────────────────────────────────── */

function makeNoteViewer() {
  const v = Object.create(CodeViewer.prototype);
  Object.assign(v, {
    mode: 'asm', showNotes: true, _notesLayout: true, noteStyle: 'ja', hexJoined: false,
    _frameIsVarAsm: false, _frameArch: 'arm64', _ctx: null, _relocMap: null, _isRelocatableObject: false,
    _regionBranchTargets: new Set(), _cfgBranchTargets: null, _program: null,
    _selLo: -1, _selHi: -1, markedRow: -1,
    symbols: { gen: 1, functionCount: 0, isFunctionStart: () => false, nameAt: () => null },
  });
  v.architectureId = () => 'arm64';
  v.pool = [];
  v.invalidate = () => {};
  v.blockAt = () => null;
  v._setOps = () => {};
  v.rowAddress = (r) => 0x1000n + BigInt(r) * 4n;
  v.noteCalls = 0;
  v._noteFor = function (row, idx, mn, ops, asmEntry) {
    this.noteCalls++;
    return CodeViewer.prototype._noteFor.call(this, row, idx, mn, ops, asmEntry);
  };
  return v;
}
function makeRowEl() {
  const span = () => ({ textContent: '' });
  return {
    style: {}, className: '', _a: span(), _h: span(), _m: span(), _o: span(), _s: span(), _n: span(), _f: span(), _bt: span(),
    _nt: { nodeValue: '' }, _row: -1, _addr: null, _hex: null, _mn: null, _ops: null, _ascii: null, _top: -1, _cls: '', _note: null, _fn: null, _sblk: null, _sblkName: null,
  };
}

test('P1-2: a row repainted with the same instruction does not recompute its note, in any pooled element', () => {
  const v = makeNoteViewer();
  const el = makeRowEl();
  const asmEntry = { mn: ['mov', 'add'], ops: ['x0, #1', 'x0, x0, #2'] };
  const bytes = new Uint8Array([0, 0, 0, 0]);
  const paint = (mn = 'add', ops = 'x0, x0, #2', target = el) => v._paintBase(target, 1, 24, 0x1004n, bytes, mn, ops, { idx: 1, asmEntry });
  paint();
  assert.equal(v.noteCalls, 1);
  const first = el._nt.nodeValue;
  assert.ok(first.length > 0, 'arm64 add gets a 解説 note');
  paint(); paint();
  assert.equal(v.noteCalls, 1, 'same row, same instruction: note is reused on scroll frames');
  assert.equal(el._nt.nodeValue, first);
  // Scrolling shifts rows between pooled elements: another element showing the row reuses it too.
  const other = makeRowEl();
  paint(undefined, undefined, other);
  assert.equal(v.noteCalls, 1, 'the cache follows the row, not the pooled element');
  assert.equal(other._nt.nodeValue, first);

  paint('sub', 'x0, x0, #2');
  assert.equal(v.noteCalls, 2, 'a different instruction recomputes');
  paint();
  assert.equal(v.noteCalls, 3);

  v.setCommentProvider(null); // like setNotes / setBlockOverlay / clearBranchTargets / chunkArrived: resets notes
  paint();
  assert.equal(v.noteCalls, 4, 'the existing note reset drops the cache');

  v.symbols.gen = 2; // rename / new functions
  paint();
  assert.equal(v.noteCalls, 5, 'a new symbol generation recomputes');

  v._regionBranchTargets.add('4096');
  paint();
  assert.equal(v.noteCalls, 6, 'a newly known branch target recomputes');

  v.noteStyle = 'en';
  paint();
  assert.equal(v.noteCalls, 7, 'a note-style change recomputes');
  paint();
  assert.equal(v.noteCalls, 7);

  // A new disassembly of the chunk (new asmEntry) starts fresh.
  v._paintBase(el, 1, 24, 0x1004n, bytes, 'add', 'x0, x0, #2', { idx: 1, asmEntry: { mn: ['mov', 'add'], ops: ['x0, #1', 'x0, x0, #2'] } });
  assert.equal(v.noteCalls, 8);
});

/* ── 3. omnibox ────────────────────────────────────────────────── */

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


async function withCommandCenter(fn) {
  const { mockWindow, mockDocument, MockElement } = createMockDom();
  const prev = { window: globalThis.window, document: globalThis.document, matchMedia: globalThis.matchMedia, root: globalThis.__HEX_UI_ROOT__ };
  globalThis.window = mockWindow;
  globalThis.document = mockDocument;
  globalThis.matchMedia = mockWindow.matchMedia;
  globalThis.__HEX_UI_ROOT__ = mockDocument.documentElement;
  try {
    const { installCommandCenter } = await import('../../js/ui/product-base.js');
    const host = new MockElement('div');
    const app = {
      bookmarks: { list: () => [{ addr: 0x1000n, name: 'main', note: 'entry point' }, { addr: 0x2000n, name: 'helper', note: '' }] },
      navigation: { entries: () => [] },
      store: { get: () => null },
    };
    const cc = installCommandCenter(app, { navigate: () => true }, { register() {} }, host, () => null);
    const results = host.querySelector('.ui-command-results');
    let rectReads = 0;
    const rect = { top: 40, left: 12, right: 320, bottom: 84, width: 308, height: 44 };
    cc.input.getBoundingClientRect = () => { rectReads++; return rect; };
    let reveals = 0;
    MockElement.prototype.scrollIntoView = function () { reveals++; };
    try { await fn({ cc, results, reads: () => rectReads, reveals: () => reveals }); } finally { cc.destroy(); }
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.matchMedia = prev.matchMedia;
    globalThis.__HEX_UI_ROOT__ = prev.root;
  }
}

test('#10108: leaving the command field dismisses both current and pending suggestions', async () => {
  await withCommandCenter(async ({ cc, results }) => {
    for (const pending of [false, true]) {
      cc.input.value = '';
      cc.input.focus();
      assert.ok(!results.hidden && results.children.length > 0);
      cc.input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {} });
      if (pending) {
        cc.input.value = 'zz';
        cc.input.dispatchEvent({ type: 'input' });
        assert.equal(results.dataset.stale, 'true');
      }
      cc.input.blur();
      assert.equal(results.hidden, true);
      assert.equal(results.children.length, 0);
      assert.equal(cc.input.getAttribute('aria-expanded'), 'false');
      assert.equal(cc.input.getAttribute('aria-activedescendant'), null);
    }
  });
});

test('P1-3: typing keeps the previous omnibox results up (stale) instead of blanking them', async () => {
  await withCommandCenter(async ({ cc, results }) => {
    cc.input.focus();
    assert.equal(results.hidden, false, 'focus opens the list');
    const before = results.children.length;
    assert.ok(before > 0);
    cc.input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {} });
    assert.ok(cc.input.getAttribute('aria-activedescendant'), 'an option is active before typing');

    cc.input.value = 'zz';
    cc.input.dispatchEvent({ type: 'input' });
    assert.equal(results.hidden, false, 'no blink: the list stays up while the new query is pending');
    assert.equal(results.children.length, before);
    assert.equal(results.dataset.stale, 'true');
    assert.equal(results.getAttribute('aria-busy'), 'true');
    assert.equal(cc.input.getAttribute('aria-activedescendant'), null, 'stale options are not active');
    assert.equal(results.children.some((row) => row.classList.contains('active')), false);

    // Arrow/Enter do not pick a stale option (Enter falls through to submit, which re-resolves).
    let prevented = false;
    cc.input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(cc.input.getAttribute('aria-activedescendant'), null);

    // Escape still closes it.
    cc.input.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {} });
    assert.equal(results.hidden, true);
    assert.equal(results.dataset.stale, undefined);
  });
});

test('P1-3: the omnibox measures the input when the list opens, not on every refresh', async () => {
  await withCommandCenter(async ({ cc, results, reads }) => {
    cc.input.focus();
    assert.equal(results.hidden, false);
    assert.equal(reads(), 1, 'one measurement when the list opens');
    assert.equal(results.style.getPropertyValue('--ui-omnibox-top'), '88px');
    // Refreshes while open (here: back to the empty-query list, which renders synchronously).
    for (let i = 0; i < 3; i++) {
      cc.input.value = 'q';
      cc.input.dispatchEvent({ type: 'input' });
      cc.input.value = '';
      cc.input.dispatchEvent({ type: 'input' });
      assert.equal(results.hidden, false);
      assert.equal(results.dataset.stale, undefined, 'a fresh render clears the stale mark');
    }
    assert.equal(reads(), 1, 'no layout read per keystroke/refresh while the list stays open');
  });
});

test('P1-3: auto-selecting the first row of a rebuilt, unscrolled list does not scroll it into view', async () => {
  await withCommandCenter(async ({ cc, results, reveals }) => {
    cc.input.focus();
    for (const q of ['>', '>c', '>co']) {
      cc.input.value = q;
      cc.input.dispatchEvent({ type: 'input' });
      await new Promise((r) => setTimeout(r, 120)); // clock-ok: past the 80 ms omnibox debounce (test only)
      assert.equal(results.hidden, false);
      assert.ok(cc.input.getAttribute('aria-activedescendant'), `${q}: first command auto-selected`);
    }
    assert.equal(reveals(), 0, 'no scrollIntoView (forced layout) per refresh');
    // Arrow keys still keep the active row in view.
    cc.input.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {} });
    assert.equal(reveals(), 1);
  });
});

/* ── 4. graphs ─────────────────────────────────────────────────── */

class GEl {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this.style = {};
    this.listeners = new Map();
    this.cls = new Set();
    this.clientWidth = 320;
    this.clientHeight = 320;
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.isConnected = true;
    this.textContent = '';
    const self = this;
    this.classList = {
      add: (...n) => n.forEach((x) => self.cls.add(x)),
      remove: (...n) => n.forEach((x) => self.cls.delete(x)),
      contains: (n) => self.cls.has(n),
      toggle: (n, f) => { const on = f === undefined ? !self.cls.has(n) : !!f; if (on) self.cls.add(n); else self.cls.delete(n); return on; },
    };
  }
  set className(v) { this.cls = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.cls].join(' '); }
  append(...c) { this.children.push(...c); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  removeEventListener() {}
  dispatch(type, init = {}) {
    let defaultPrevented = false;
    const ev = { type, target: this, ...init, preventDefault() { defaultPrevented = true; }, stopPropagation() {} };
    for (const fn of this.listeners.get(type) || []) fn(ev);
    return { defaultPrevented };
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  closest() { return null; }
  querySelector() { return null; }
}

function withGraphDom(fn) {
  const prev = { document: globalThis.document, raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  const queue = [];
  globalThis.document = { createElement: (t) => new GEl(t), createElementNS: (_n, t) => new GEl(t) };
  globalThis.requestAnimationFrame = (cb) => { queue.push(cb); return queue.length; };
  globalThis.cancelAnimationFrame = () => {};
  try { return fn(() => { while (queue.length) queue.shift()(); }); } finally {
    globalThis.document = prev.document;
    globalThis.requestAnimationFrame = prev.raf;
    globalThis.cancelAnimationFrame = prev.caf;
  }
}

const bigNodes = Array.from({ length: 14 }, (_, id) => ({
  id, title: `0x${(0x1000 + id * 64).toString(16)}`, kind: id === 0 ? 'entry' : '',
  lines: [`ldr x${id % 8}, [x19, #${id * 8}]`, 'bl some_rather_long_function_name', 'cbz x0, 0x1040'],
}));
const bigEdges = bigNodes.slice(1).map((n, i) => ({ from: i, to: n.id, kind: i % 2 ? 'true' : 'jump' })).concat([{ from: 0, to: 7, kind: 'false' }, { from: 3, to: 11, kind: 'false' }]);

test('P1-6: a large graph opens at a readable zoom on its entry block, not at an unreadable fit', () => {
  withGraphDom((flush) => {
    const wrap = renderGraph(bigNodes, bigEdges, {});
    wrap.clientWidth = 390; wrap.clientHeight = 420; // phone
    flush();
    const svg = wrap.children.find((c) => c.tagName === 'SVG');
    const [, , vw, vh] = svg.getAttribute('viewBox').split(' ').map(Number);
    const box = svg.children.find((c) => c.getAttribute?.('data-node-id') === '0').children[0];
    const layout = { width: vw, height: vh, pos: new Map([[0, { x: +box.getAttribute('x'), y: +box.getAttribute('y'), w: +box.getAttribute('width') }]]) };
    const fitScale = Math.min((390 - 24) / layout.width, (420 - 24) / layout.height);
    assert.ok(fitScale < GRAPH_READABLE_SCALE, `test graph must not fit readably (fit ${fitScale})`);
    assert.equal(Number(svg.getAttribute('width')), Math.round(layout.width * GRAPH_READABLE_SCALE));
    const entry = layout.pos.get(0);
    const s = GRAPH_READABLE_SCALE;
    const expLeft = Math.max(0, Math.min((entry.x + entry.w / 2) * s - 390 / 2, layout.width * s - 390));
    assert.equal(Math.round(wrap.scrollLeft), Math.round(expLeft), 'entry block centred horizontally');
    assert.equal(Math.round(wrap.scrollTop), Math.round(Math.max(0, entry.y * s - 12)), 'entry block at the top');
    assert.equal(wrap.classList.contains('graph-fits-y'), false, 'a tall graph keeps vertical pan');
    // 全体 still fits everything.
    const bar = wrap.children.find((c) => c.cls.has('graph-tools'));
    bar.children[3].dispatch('click');
    assert.ok(Number(svg.getAttribute('width')) < Math.round(layout.width * s));
    wrap.dispose();
  });
});

test('REG-UI-GRAPH-AUTOFIT: a tall Flow never rounds to an invisible SVG or zero percent', () => {
  withGraphDom((flush) => {
    const nodes = Array.from({ length: 1800 }, (_, id) => ({ ...bigNodes[0], id }));
    const wrap = renderGraph(nodes, nodes.slice(1).map(({ id }) => ({ from: id - 1, to: id, kind: 'jump' })), {});
    wrap.closest = selector => selector === '.ui-graph-shell' ? {} : null;
    wrap.clientWidth = 320;
    wrap.clientHeight = 340;
    const [svg, tools] = wrap.children;
    tools.offsetHeight = 38;
    flush();
    assert.ok(+svg.getAttribute('width') >= 1);
    assert.ok(+svg.getAttribute('height') > 0 && +svg.getAttribute('height') < 340);
    assert.equal(tools.children[1].textContent, '<1%');
    wrap.dispose();
  });
});

test('REG-UI-GRAPH-AUTOFIT: Calls and Flow open readably, then 全体 fits below 20% until manually zoomed', () => {
  withGraphDom((flush) => {
    const previous = globalThis.ResizeObserver;
    let resize;
    globalThis.ResizeObserver = class {
      constructor(callback) { resize = callback; }
      observe() {}
      disconnect() {}
    };
    try {
      for (const kind of ['flow', 'calls']) {
        const edges = kind === 'flow' ? bigEdges : bigNodes.slice(1).map(n => ({ from: 0, to: n.id, kind: 'call' }));
        const open = (width, height) => {
          const wrap = renderGraph(bigNodes, edges, { viewKey: kind + ':autofit:4096', instructions: kind === 'flow' });
          wrap.closest = selector => selector === '.ui-graph-shell' ? {} : null;
          const [svg, tools] = wrap.children;
          tools.offsetHeight = 38;
          wrap.clientWidth = width;
          wrap.clientHeight = height;
          flush();
          return { wrap, svg, tools };
        };
        const large = open(1100, 800);
        large.wrap.dispose();
        const { wrap, svg, tools } = open(320, 330);
        const [, , w, h] = svg.getAttribute('viewBox').split(' ').map(Number);
        const checkFit = () => {
          const scale = Math.min(1, (wrap.clientWidth - 24) / w, (wrap.clientHeight - tools.offsetHeight - 24) / h);
          assert.equal(+svg.getAttribute('width'), Math.round(w * scale), kind);
          assert.equal(+svg.getAttribute('height'), Math.round(h * scale), kind);
          assert.equal(wrap.scrollLeft, 0);
          assert.equal(wrap.scrollTop, 0);
          assert.ok(wrap.classList.contains('graph-fits-y'));
          return scale;
        };
        assert.equal(+svg.getAttribute('width'), w, kind + ' opens at 100% when the labels would be unreadable');
        tools.children[3].dispatch('click');
        assert.ok(checkFit() < 0.2, kind + ' exercises the old zoom floor');
        {
          const read = tools.children.find(b => /Read the entry block|先頭ブロック|Read the current function|現在の関数/.test(b.getAttribute?.('aria-label') || ''));
          assert.ok(read, 'a named control opens a legible view without guessing the percentage shortcut');
          read.dispatch('click');
          assert.equal(+svg.getAttribute('width'), w);
          tools.children[3].dispatch('click');
          checkFit();
        }
        tools.children[0].dispatch('click');
        checkFit();
        tools.children[2].dispatch('click');
        tools.children[0].dispatch('click');
        const manualWidth = +svg.getAttribute('width');
        wrap.clientWidth = 768;
        wrap.clientHeight = 1024;
        resize();
        assert.equal(+svg.getAttribute('width'), manualWidth, 'manual zoom survives a larger viewport');
        tools.children[0].dispatch('click');
        assert.ok(+svg.getAttribute('width') <= manualWidth, 'zoom out cannot enlarge the resized graph');
        const resizeCurrent = resize;
        const restored = open(768, 1024);
        assert.equal(+restored.svg.getAttribute('width'), manualWidth, 'reopen preserves manual zoom below 20%');
        restored.wrap.dispose();
        resize = resizeCurrent;
        tools.children[3].dispatch('click');
        checkFit();
        wrap.clientWidth = 580;
        wrap.clientHeight = 520;
        resize();
        checkFit();
        tools.children[1].dispatch('click');
        assert.equal(+svg.getAttribute('width'), w, 'reset to readable size');
        wrap.clientWidth = 390;
        wrap.clientHeight = 420;
        resize();
        assert.equal(+svg.getAttribute('width'), w, 'manual view survives a resize');
        tools.children[3].dispatch('click');
        checkFit();
        wrap.dispose();
      }
    } finally { globalThis.ResizeObserver = previous; }
  });
});

test('REG-UI-FLOW-OPEN-READABLE: Flow opens on its entry block at a legible size and keeps the view it was left in', () => {
  withGraphDom((flush) => {
    const previous = globalThis.ResizeObserver;
    let resize;
    globalThis.ResizeObserver = class { constructor(callback) { resize = callback; } observe() {} disconnect() {} };
    try {
      const open = (viewKey, width, height, nodes = bigNodes, edges = bigEdges) => {
        const wrap = renderGraph(nodes, edges, { viewKey, instructions: true });
        wrap.closest = selector => selector === '.ui-graph-shell' ? {} : null;
        const [svg, tools] = wrap.children;
        tools.offsetHeight = 38;
        wrap.clientWidth = width;
        wrap.clientHeight = height;
        flush();
        const [, , w, h] = svg.getAttribute('viewBox').split(' ').map(Number);
        const box = svg.children.find(c => c.getAttribute?.('data-node-id') === '0').children[0];
        const entry = { x: +box.getAttribute('x'), y: +box.getAttribute('y'), w: +box.getAttribute('width') };
        const atEntry = () => {
          assert.equal(+svg.getAttribute('width'), w, 'full size');
          assert.equal(tools.children[1].textContent, '100%');
          assert.ok(wrap.scrollLeft <= entry.x, 'the start of the entry text is visible');
          if (entry.w <= wrap.clientWidth) assert.ok(wrap.scrollLeft + wrap.clientWidth >= entry.x + entry.w);
          assert.ok(wrap.scrollTop <= entry.y && entry.y - wrap.scrollTop < 40, 'the entry block is at the top');
        };
        return { wrap, svg, tools, w, h, atEntry };
      };
      for (const [width, height] of [[320, 330], [768, 700], [1100, 800]]) {
        const { wrap, atEntry } = open('flow:readable:1', width, height);
        atEntry();
        wrap.dispatch('scroll'); // the event of the placement itself
        wrap.clientWidth = width + 60;
        resize();
        atEntry();
        wrap.dispose();
      }
      // A block wider than the panel starts at its left edge.
      const narrow = open('flow:readable:2', 120, 330);
      narrow.atEntry();
      narrow.wrap.dispose();
      // 全体 is kept when the function is shown again, and follows the panel.
      const whole = open('flow:readable:3', 320, 330);
      whole.tools.children[3].dispatch('click');
      whole.wrap.dispose();
      const again = open('flow:readable:3', 390, 420);
      assert.equal(+again.svg.getAttribute('width'), Math.round(again.w * Math.min((390 - 24) / again.w, (420 - 38 - 24) / again.h)));
      again.wrap.dispose();
      // A pan is kept, also through a resize.
      const panned = open('flow:readable:4', 320, 330);
      panned.wrap.scrollTop += 200;
      const top = panned.wrap.scrollTop;
      panned.wrap.dispatch('scroll');
      panned.wrap.clientWidth = 390;
      resize();
      assert.equal(panned.wrap.scrollTop, top);
      panned.wrap.dispose();
      const back = open('flow:readable:4', 390, 330);
      assert.equal(back.wrap.scrollTop, top);
      back.wrap.dispose();
      // A Flow that is readable as a whole shows all of it.
      const small = open('flow:readable:5', 900, 700, [{ id: 0, title: '0x1000', kind: 'entry', lines: ['ret'] }], []);
      assert.equal(+small.svg.getAttribute('width'), small.w);
      assert.ok(small.wrap.classList.contains('graph-fits-y'));
      small.wrap.dispose();
    } finally { globalThis.ResizeObserver = previous; }
  });
});

test('P1-6: a graph that fits vertically lets vertical swipes and wheel reach the page', () => {
  withGraphDom((flush) => {
    const nodes = [{ id: 0, title: '0x1000', kind: 'entry', lines: ['ret'] }];
    const wrap = renderGraph(nodes, [], {});
    wrap.clientWidth = 900; wrap.clientHeight = 500;
    flush();
    assert.equal(wrap.classList.contains('graph-fits-y'), true);
    assert.equal(wrap.dispatch('wheel', { deltaX: 0, deltaY: 120, clientX: 10, clientY: 10 }).defaultPrevented, false, 'vertical wheel scrolls the page');
    assert.equal(wrap.dispatch('wheel', { deltaX: 60, deltaY: 0, clientX: 10, clientY: 10 }).defaultPrevented, true, 'horizontal wheel still pans');
    assert.equal(wrap.dispatch('wheel', { ctrlKey: true, deltaX: 0, deltaY: 120, clientX: 10, clientY: 10 }).defaultPrevented, true, 'ctrl+wheel still zooms');
    const css = readText('css/app.css');
    // pan-y alone is not enough: overscroll-behavior: contain on the wrapper
    // stops the swipe from chaining to the page even with nothing to scroll.
    assert.match(css, /\.graphwrap\.graph-fits-y\s*\{\s*touch-action:\s*pan-y;\s*overscroll-behavior-y:\s*auto;\s*\}/);
    wrap.dispose();
  });
});

test('P1-7: showing the same graph again restores its zoom and scroll', () => {
  withGraphDom((flush) => {
    const first = renderGraph(bigNodes, bigEdges, { viewKey: 'flow:test:4096' });
    first.clientWidth = 1000; first.clientHeight = 700;
    flush();
    const bar = first.children.find((c) => c.cls.has('graph-tools'));
    bar.children[2].dispatch('click'); // ＋
    bar.children[2].dispatch('click');
    first.scrollLeft = 140; first.scrollTop = 260; first.dispatch('scroll');
    const zoomedW = first.children.find((c) => c.tagName === 'SVG').getAttribute('width');
    first.dispose();

    const again = renderGraph(bigNodes, bigEdges, { viewKey: 'flow:test:4096' });
    again.clientWidth = 1000; again.clientHeight = 700;
    flush();
    assert.equal(again.children.find((c) => c.tagName === 'SVG').getAttribute('width'), zoomedW);
    assert.equal(again.scrollLeft, 140);
    assert.equal(again.scrollTop, 260);
    again.dispose();

    const other = renderGraph(bigNodes, bigEdges, { viewKey: 'flow:test:8192' });
    other.clientWidth = 1000; other.clientHeight = 700;
    flush();
    assert.notEqual(other.children.find((c) => c.tagName === 'SVG').getAttribute('width'), zoomedW, 'another function opens fresh');
    other.dispose();
  });
});

test('P1-5: the graph zoom bar sticks to the visible corner instead of scrolling with the graph', () => {
  const css = readText('css/app.css');
  const tools = css.match(/\.graph-tools\s*\{[^}]*\}/)?.[0] || '';
  assert.match(tools, /position:\s*sticky/);
  assert.match(tools, /right:\s*10px/);
  assert.match(tools, /bottom:\s*10px/);
  const wrapRule = css.match(/(?:^|\n)\.graphwrap\s*\{[^}]*\}/)?.[0] || '';
  assert.match(wrapRule, /display:\s*grid/);
  assert.doesNotMatch(wrapRule, /grid-template/, 'auto tracks stretch to the view and grow to the graph');
  assert.match(css, /\.graph \{[^}]*grid-area:\s*1 \/ 1/);
  assert.match(tools, /grid-area:\s*1 \/ 1/);
  // The product flow / calls tabs key their graphs so ← 戻る restores the view.
  const pb = readText('js/ui/product-base.js');
  assert.equal((pb.match(/renderGraph\([^)]*\{ viewKey: graphViewKey\('flow'\), instructions: true \}\)/g) || []).length, 2);
  assert.equal((pb.match(/renderGraph\([^)]*\{ viewKey: graphViewKey\('calls'\) \}\)/g) || []).length, 1);
});

test('REG-GRAPH-EDGE-DOM: direct calls allocate only the paths they display and still highlight', () => {
  withGraphDom((flush) => {
    const create = document.createElementNS;
    let paths = 0;
    document.createElementNS = (ns, tag) => {
      if (tag === 'path') paths++;
      return create(ns, tag);
    };
    const nodes = Array.from({ length: 101 }, (_, id) => ({ id, kind: id ? '' : 'entry', title: 'f' + id }));
    const edges = nodes.slice(1).map(({ id }) => ({ from: 0, to: id, kind: 'call' }));
    edges.push({ from: 1, to: 0, kind: 'back' });
    const wrap = renderGraph(nodes, edges);
    flush();
    const [svg] = wrap.children;
    const groups = svg.children.filter(g => g.getAttribute('class') === 'g-edge-group');
    assert.equal(groups.length, edges.length);
    for (const group of groups) {
      const [hit, ...paint] = group.children;
      const path = paint.at(-1);
      const back = path.getAttribute('class') === 'g-edge back';
      assert.equal(paint.length, back ? 2 : 1);
      svg.dispatch('pointerover', { target: hit });
      assert.equal(+path.style.strokeWidth, back ? 4.1 : 3.2);
      if (back) assert.equal(+paint[0].style.strokeWidth, 9.4);
      svg.dispatch('pointerout', { target: hit });
      assert.equal(+path.style.strokeWidth, back ? 2.5 : 1.6);
      if (back) assert.equal(+paint[0].style.strokeWidth, 7);
    }
    const markerPaths = svg.children[0].children.length;
    assert.equal(paths, markerPaths + groups.reduce((sum, g) => sum + g.children.length, 0));
    wrap.dispose();
  });
});

test('REG-GRAPH-VIEWPORT-DOM: pan and zoom write only changed overview coordinates', () => {
  withGraphDom((flush) => {
    const wrap = renderGraph(bigNodes, bigEdges, { viewKey: 'viewport-writes', instructions: true });
    flush();
    const [, bar] = wrap.children;
    const rect = bar.children.find(c => c.getAttribute('class') === 'graph-overview').children[1];
    const writes = [];
    const set = rect.setAttribute.bind(rect);
    rect.setAttribute = (name, value) => { writes.push(name); set(name, value); };
    const y = +rect.getAttribute('y');
    for (let i = 0; i < 100; i++) {
      wrap.scrollTop += 1;
      wrap.dispatch('scroll');
    }
    assert.ok(+rect.getAttribute('y') > y);
    assert.equal(writes.length, 100);
    assert.ok(writes.every(key => key === 'y'));
    writes.length = 0;
    const h = +rect.getAttribute('height');
    bar.children[2].dispatch('click');
    assert.ok(+rect.getAttribute('height') < h);
    assert.equal(new Set(writes).size, writes.length, 'zoom draws the final position once');
    writes.length = 0;
    wrap.dispatch('scroll');
    assert.deepEqual(writes, [], 'the scroll event after zoom has the same position');
    wrap.dispose();
  });
});
