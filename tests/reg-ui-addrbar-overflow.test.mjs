// REG-UI-ADDRBAR-OVERFLOW: on a 375px phone the code view's address bar
// (0x002101A8 ☆ .text Xrefs Patch Find bytes) cut the last pill to "Find by"
// with no sign that the bar scrolls sideways. Expected: while controls are
// hidden past the right edge the bar is marked data-overflow-end="true" and
// its right edge fades; when everything fits, or once scrolled to the end, it
// is "false" and nothing fades. The horizontal-scroll design (A1-b) is kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { addrbarHidesContentAtEnd, bindAddrbarOverflow } from '../js/ui/product-base.js';

test('REG-UI-ADDRBAR-OVERFLOW: hidden-end predicate', () => {
  // Values measured in Chromium for prog.elf at iPhone SE width.
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 320, scrollWidth: 416, scrollLeft: 0 }), true);
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 320, scrollWidth: 416, scrollLeft: 96 }), false);
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 320, scrollWidth: 416, scrollLeft: 95.5 }), false, 'sub-pixel remainder is not hidden content');
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 1366, scrollWidth: 1366, scrollLeft: 0 }), false);
  assert.equal(addrbarHidesContentAtEnd({ clientWidth: 0, scrollWidth: 416, scrollLeft: 0 }), false, 'a hidden bar is not marked');
  assert.equal(addrbarHidesContentAtEnd(null), false);
});

test('REG-UI-ADDRBAR-OVERFLOW: runtime scroll, ResizeObserver, window.resize fallback, and detach cleanup', () => {
  const makeBar = () => {
    const listeners = new Map();
    const childA = { id: 'a' };
    const childB = { id: 'b' };
    return {
      clientWidth: 320,
      scrollWidth: 416,
      scrollLeft: 0,
      dataset: {},
      children: [childA, childB],
      listeners,
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type, fn) { if (listeners.get(type) === fn) listeners.delete(type); },
    };
  };

  // Path 1: ResizeObserver available
  let roCb = null;
  let observed = [];
  let disconnected = false;
  class MockRO {
    constructor(cb) { roCb = cb; }
    observe(el) { observed.push(el); }
    disconnect() { disconnected = true; }
  }
  const bar = makeBar();
  const { sync, detach } = bindAddrbarOverflow(bar, { ResizeObserverImpl: MockRO, win: null });
  assert.equal(observed.length, 3, 'observes bar + children');
  sync();
  assert.equal(bar.dataset.overflowEnd, 'true');
  // Scroll to end -> false
  bar.scrollLeft = 96;
  bar.listeners.get('scroll')();
  assert.equal(bar.dataset.overflowEnd, 'false');
  // ResizeObserver fires when pill grows -> true
  bar.scrollWidth = 500;
  roCb();
  assert.equal(bar.dataset.overflowEnd, 'true');
  // Detach cleans up scroll listener, observer, and dataset attribute
  detach();
  assert.equal(disconnected, true);
  assert.equal(bar.listeners.has('scroll'), false);
  assert.equal('overflowEnd' in bar.dataset, false);

  // Path 2: ResizeObserver unavailable -> window.resize fallback
  const bar2 = makeBar();
  const winListeners = new Map();
  const mockWin = {
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type, fn) { if (winListeners.get(type) === fn) winListeners.delete(type); },
  };
  const b2 = bindAddrbarOverflow(bar2, { ResizeObserverImpl: null, win: mockWin });
  assert.equal(winListeners.has('resize'), true);
  winListeners.get('resize')();
  assert.equal(bar2.dataset.overflowEnd, 'true');
  bar2.clientWidth = 416;
  winListeners.get('resize')();
  assert.equal(bar2.dataset.overflowEnd, 'false');
  b2.detach();
  assert.equal(winListeners.has('resize'), false);
  assert.equal('overflowEnd' in bar2.dataset, false);

  const css = fs.readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.addrbar\[data-overflow-end="true"\] \{[^}]*mask-image: linear-gradient\(to right, #000 calc\(100% - 36px\), transparent\);/);
  // A1-b: the bar still scrolls horizontally.
  assert.match(css, /\.addrbar\s*\{[^}]*overflow-x:\s*auto;/);
});

// The アセンブリ/16進 switch and 解説 join the bar (in an .addr-modes span) after
// bindAddrbarOverflow ran; update() skips re-measuring because the observer
// "tracks content", so that span must be observed too.
test('REG-UI-ADDRBAR-OVERFLOW: a child appended after binding is observed', () => {
  const observed = [];
  class MockRO { constructor() {} observe(el) { observed.push(el); } disconnect() {} }
  const bar = { clientWidth: 320, scrollWidth: 320, scrollLeft: 0, dataset: {}, children: [{ id: 'a' }], addEventListener() {}, removeEventListener() {} };
  const binding = bindAddrbarOverflow(bar, { ResizeObserverImpl: MockRO, win: null });
  assert.equal(binding.tracksContent, true);
  const modes = { id: 'addr-modes' };
  bar.scrollWidth = 480;
  binding.observe(modes);
  assert.ok(observed.includes(modes), 'the late child is observed');
  assert.equal(bar.dataset.overflowEnd, 'true', 'and the bar is re-measured once');
  binding.detach();
  binding.observe({ id: 'after-detach' });
  assert.equal(observed.some((el) => el.id === 'after-detach'), false);

  const src = fs.readFileSync(new URL('../js/ui/product-base.js', import.meta.url), 'utf8');
  assert.match(src, /addrbar\.append\(modes\);[\s\S]{0,400}?observeAddrbarChild\(modes\);/, 'placeModes observes the span it appends');
});
