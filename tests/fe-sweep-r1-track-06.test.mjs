import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeViewer } from '../js/viewer.js';
import { installViewerDragReturnGuard } from '../js/ui/viewer-gesture-guard.js';
import { renderGraph } from '../js/graphview-base.js';
import { setSyncAddress, syncAddressFor, nodeIndexForAddress, highlightGraphNode } from '../js/ui/view-sync.js';
import { installDyldRuntimeNavigation } from '../js/ui/dyld-runtime-navigation.js';

function createMockClassList(el) {
  const set = new Set();
  return {
    add(...names) { for (const n of names) if (n) set.add(n); el._className = [...set].join(' '); },
    remove(...names) { for (const n of names) set.delete(n); el._className = [...set].join(' '); },
    toggle(name, force) {
      const on = force === undefined ? !set.has(name) : !!force;
      if (on) set.add(name); else set.delete(name);
      el._className = [...set].join(' ');
      return on;
    },
    contains(name) { return set.has(name); },
    _syncFromString(str) {
      set.clear();
      for (const token of String(str || '').split(/\s+/).filter(Boolean)) set.add(token);
    },
  };
}

class MockNode {
  constructor(tag, ns = null) {
    this.tagName = String(tag).toUpperCase();
    this.namespaceURI = ns;
    this.parentElement = null;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {
      _props: {},
      setProperty(k, v) { this._props[k] = String(v); },
      getPropertyValue(k) { return this._props[k] ?? ''; },
    };
    this._className = '';
    this.classList = createMockClassList(this);
    this._listeners = [];
    this._captured = new Set();
    this.clientWidth = 400;
    this.clientHeight = 240;
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.disabled = false;
    this.hidden = false;
    this.title = '';
    this._textContent = '';
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); this.classList._syncFromString(this._className); }
  get textContent() { return this._textContent || this.children.map((c) => c.textContent ?? c.nodeValue ?? '').join(''); }
  set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
  get nextSibling() {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i >= 0 ? this.parentElement.children[i + 1] ?? null : null;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (!n) continue;
      if (n.isFragment) {
        for (const ch of n.children.slice()) this.append(ch);
      } else {
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }
  appendChild(n) { this.append(n); return n; }
  insertBefore(n, ref) {
    n.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, n);
    else this.children.push(n);
    return n;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  setAttribute(k, v) {
    const val = String(v);
    this.attributes[k] = val;
    if (k === 'class') this.className = val;
    if (k === 'id') this.id = val;
  }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }
  setPointerCapture(id) { this._captured.add(id); }
  hasPointerCapture(id) { return this._captured.has(id); }
  releasePointerCapture(id) { this._captured.delete(id); }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight }; }
  scrollIntoView() { this.scrolled = true; }
  matches(sel) {
    const parts = sel.split('.').filter(Boolean);
    return parts.every((c) => this.classList.contains(c));
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur.matches?.(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const ch of n.children || []) {
        if (ch.matches?.(sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const signal = typeof opts === 'object' ? opts?.signal : null;
    if (signal?.aborted) return;
    const rec = { type, fn, capture };
    this._listeners.push(rec);
    if (signal) {
      signal.addEventListener('abort', () => {
        const i = this._listeners.indexOf(rec);
        if (i >= 0) this._listeners.splice(i, 1);
      }, { once: true });
    }
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    this._listeners = this._listeners.filter((r) => !(r.type === type && r.fn === fn && r.capture === capture));
  }
  dispatch(type, init = {}) {
    const path = [];
    let cur = this;
    while (cur) { path.unshift(cur); cur = cur.parentElement; }
    let stopped = false;
    let immStopped = false;
    let prevented = false;
    const event = {
      type,
      target: this,
      pointerId: 1,
      pointerType: 'touch',
      button: 0,
      isPrimary: true,
      clientX: 0,
      clientY: 0,
      deltaX: 0,
      deltaY: 0,
      ctrlKey: false,
      metaKey: false,
      ...init,
      get defaultPrevented() { return prevented; },
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stopped = true; immStopped = true; },
    };
    // Capture phase
    for (const node of path) {
      for (const rec of node._listeners.slice()) {
        if (rec.type === type && rec.capture) {
          rec.fn(event);
          if (immStopped) return event;
        }
      }
      if (stopped) return event;
    }
    // Bubble phase
    for (let i = path.length - 1; i >= 0; i--) {
      const node = path[i];
      for (const rec of node._listeners.slice()) {
        if (rec.type === type && !rec.capture) {
          rec.fn(event);
          if (immStopped) return event;
        }
      }
      if (stopped) return event;
    }
    return event;
  }
}

function withMockDom(fn) {
  const prevDoc = globalThis.document;
  const prevGcs = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const rootEl = new MockNode('html');
  const bodyEl = new MockNode('body');
  const overlaysEl = new MockNode('div');
  overlaysEl.id = 'overlays';
  bodyEl.append(overlaysEl);
  rootEl.append(bodyEl);
  const byId = new Map();
  let nextRaf = 1;
  const rafQueue = new Map();

  const doc = {
    documentElement: rootEl,
    body: bodyEl,
    _listeners: [],
    createElement(tag) { return new MockNode(tag); },
    createElementNS(ns, tag) { return new MockNode(tag, ns); },
    createTextNode(text) { return { nodeValue: String(text ?? '') }; },
    createDocumentFragment() { return { isFragment: true, children: [], appendChild(n) { this.children.push(n); } }; },
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      const walk = (n) => {
        if (n.id === id) return n;
        for (const ch of n.children || []) {
          const found = walk(ch);
          if (found) return found;
        }
        return null;
      };
      return walk(rootEl);
    },
    querySelector(sel) { return rootEl.querySelector(sel); },
    addEventListener(type, fn) { this._listeners.push({ type, fn }); },
    removeEventListener(type, fn) { this._listeners = this._listeners.filter((r) => !(r.type === type && r.fn === fn)); },
  };

  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRaf++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };

  const flushRaf = () => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) cb(0);
  };

  const cleanup = () => {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevGcs === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = prevGcs;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
    if (prevCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = prevCaf;
  };

  try {
    const result = fn({ doc, rootEl, bodyEl, flushRaf, rafQueue });
    if (result && typeof result.then === 'function') return result.finally(cleanup);
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function makeFixedBackend() {
  return {
    platformInfo: { capability: { architecture: 'arm64', fixedInstructionSize: 4 } },
    peek() { return null; },
    request() {},
    disassembleAt: async () => ({ supported: true, instructions: [] }),
  };
}

function makeVariableBackend(insnsByPageStart) {
  return {
    platformInfo: { capability: { architecture: 'x86_64', fixedInstructionSize: null, decode: 'supported' } },
    peek() { return null; },
    request() {},
    async disassembleAt(address, { length }) {
      const start = BigInt(address);
      const custom = insnsByPageStart?.get(start);
      if (custom) return { supported: true, instructions: custom, bytesRead: length };
      const out = [];
      let cur = start;
      const end = start + BigInt(length);
      while (cur + 2n <= end) {
        out.push({ address: cur, length: 2, bytes: new Uint8Array([0x90, 0x90]), mnemonic: 'nop', opStr: '' });
        cur += 2n;
      }
      return { supported: true, instructions: out, bytesRead: Number(cur - start) };
    },
  };
}

test('T6-01: drag-return guard cancels viewer long-press timer when stopping pointerup on multitouch', async () => {
  await withMockDom(async ({ flushRaf }) => {
    const vp = new MockNode('div');
    const rows = new MockNode('div');
    vp.append(rows);
    let longPressed = 0;
    const viewer = new CodeViewer({
      viewport: vp,
      rows,
      backend: makeFixedBackend(),
      onLongPress: () => { longPressed++; },
    });
    installViewerDragReturnGuard(viewer);
    viewer.setRegion({ id: 1, vmAddr: 0x1000n, size: 64n });
    flushRaf();

    const rowEl = rows.children[0];
    assert.ok(rowEl && rowEl._row === 0);

    // Primary touch down starts long-press timer in viewer.js
    rowEl.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 50 });
    // Secondary touch down marks gesture moved in guard
    rowEl.dispatch('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 120, clientY: 50 });
    // Release primary finger quickly; guard stops propagation but must reset viewer timer
    rowEl.dispatch('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 52, clientY: 50 });

    await new Promise((r) => setTimeout(r, 560));
    assert.equal(longPressed, 0, 'long-press must not fire after pointerup was intercepted by guard');
    viewer.dispose();
  });
});

test('T6-02/T6-03/T6-04/T6-12: graphview pan/zoom toolbar clicks, slow drag suppression, right-click guard, and dispose listener cleanup', () => {
  withMockDom(({ bodyEl, flushRaf, rafQueue }) => {
    let tapped = 0;
    const nodes = [
      { id: '0', title: '0x1000', lines: ['ret'], onTap: () => { tapped++; } },
      { id: '1', title: '0x1004', lines: ['nop'], onTap: () => { tapped++; } },
    ];
    const edges = [{ from: '0', to: '1', kind: 'jump' }];
    const wrap = renderGraph(nodes, edges, {});
    bodyEl.append(wrap);
    flushRaf();

    const svg = wrap.children.find((c) => c.tagName === 'SVG');
    const bar = wrap.children.find((c) => c.classList.contains('graph-tools'));
    const nodeG = svg.querySelector('.g-node');
    const zoomInBtn = bar.children[2];

    // T6-03: Slow drag (2px increments totaling 10px) must set moved=true and suppress node click
    nodeG.dispatch('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
    for (let i = 1; i <= 5; i++) {
      nodeG.dispatch('pointermove', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100 + i * 2, clientY: 100 });
    }
    nodeG.dispatch('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 110, clientY: 100 });
    nodeG.dispatch('click', { clientX: 110, clientY: 100 });
    assert.equal(tapped, 0, 'slow drag must suppress accidental node tap');

    // T6-02: Drag followed by toolbar button click without intermediate click must not swallow button click
    nodeG.dispatch('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
    nodeG.dispatch('pointermove', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 130, clientY: 100 });
    nodeG.dispatch('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 130, clientY: 100 });
    // No click fired after drag; now user clicks Zoom In button
    const beforeWidth = Number(svg.getAttribute('width'));
    zoomInBtn.dispatch('pointerdown', { pointerId: 2, pointerType: 'mouse', button: 0, clientX: 10, clientY: 10 });
    zoomInBtn.dispatch('pointerup', { pointerId: 2, pointerType: 'mouse', button: 0, clientX: 10, clientY: 10 });
    zoomInBtn.dispatch('click', { clientX: 10, clientY: 10 });
    const afterWidth = Number(svg.getAttribute('width'));
    assert.ok(afterWidth > beforeWidth, 'toolbar zoom-in click immediately after drag must take effect');

    // T6-04: Right click without pointerup must not leave ghost pointer or enter pinch mode
    wrap.dispatch('pointerdown', { pointerId: 9, pointerType: 'mouse', button: 2, clientX: 40, clientY: 40 });
    assert.equal(wrap.classList.contains('dragging'), false, 'right click must not start dragging');
    const widthBeforeLeftDrag = Number(svg.getAttribute('width'));
    wrap.dispatch('pointerdown', { pointerId: 10, pointerType: 'mouse', button: 0, clientX: 50, clientY: 50 });
    wrap.dispatch('pointermove', { pointerId: 10, pointerType: 'mouse', button: 0, clientX: 70, clientY: 50 });
    flushRaf();
    assert.equal(Number(svg.getAttribute('width')), widthBeforeLeftDrag, 'left drag after right click must pan, not pinch-zoom');
    // lostpointercapture clears dragging state
    wrap.dispatch('lostpointercapture', { pointerId: 10 });
    assert.equal(wrap.classList.contains('dragging'), false, 'lostpointercapture must clear dragging state');

    // T6-12: dispose aborts pan/zoom listeners so wheel no longer schedules rAF
    wrap.dispose();
    rafQueue.clear();
    wrap.dispatch('wheel', { deltaX: 0, deltaY: 20 });
    assert.equal(rafQueue.size, 0, 'wheel after dispose must not schedule rAF');
  });
});

test('T6-05/T6-06/T6-07: variable-width scrollByRows boundaries, selection/mark remap on sync, and mode switch preservation', async () => {
  await withMockDom(async ({ flushRaf }) => {
    const vp = new MockNode('div');
    vp.clientHeight = 72; // 3 visible rows at 24px
    const rows = new MockNode('div');
    vp.append(rows);

    const viewer = new CodeViewer({ viewport: vp, rows, backend: makeVariableBackend() });
    viewer.setRegion({ id: 1, vmAddr: 0x1000n, size: 40n, capability: { architecture: 'x86_64', fixedInstructionSize: null, decode: 'supported' } });
    // Wait for initial variable navigation
    await new Promise((r) => setTimeout(r, 20));
    flushRaf();
    assert.equal(viewer.totalRows, 20);

    // T6-05: Near bottom, large positive scrollByRows still reaches last row
    viewer.goToRow(15, 'top');
    viewer.scrollByRows(100);
    assert.equal(viewer.topRow(), 17); // clamped by scrollTop max (windowPx - vpH) = (20-3)*24 => row 17

    // T6-05: Near top, large negative scrollByRows at region start still reaches row 0
    viewer.goToRow(2, 'top');
    viewer.scrollByRows(-100);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(viewer.topRow(), 0, 'negative scrollByRows at region start must still reach row 0');

    // T6-06: Selection and mark remap when variableRows shifts (e.g. prepending earlier page)
    viewer.select(5, false); // address 0x100a
    viewer.mark(6);          // address 0x100c
    const selAddr = viewer.rowAddress(viewer.selectedRow);
    const markAddr = viewer.rowAddress(viewer.markedRow);
    // Simulate a prepended row by shifting localRows output
    const origLocalRows = viewer.variableIndex.localRows.bind(viewer.variableIndex);
    const shifted = [
      { kind: 'instruction', address: 0x0ffen, length: 2, bytes: new Uint8Array([0x90, 0x90]), mnemonic: 'nop', opStr: '' },
      ...origLocalRows(),
    ];
    viewer.variableIndex.localRows = () => shifted;
    viewer._syncVariableRows(0x1000n);
    assert.equal(viewer.rowAddress(viewer.selectedRow), selAddr, 'selectedRow must stay on same address after variableRows shift');
    assert.equal(viewer.rowAddress(viewer.markedRow), markAddr, 'markedRow must stay on same address after variableRows shift');
    viewer.variableIndex.localRows = origLocalRows;
    viewer._syncVariableRows(0x1000n);

    // T6-07: Switching asm -> hex remaps markedRow instead of leaving stale row index
    viewer.select(4, false); // 0x1008
    viewer.mark(4);          // 0x1008
    viewer.setMode('hex');
    assert.equal(viewer.rowAddress(viewer.markedRow), 0x1008n, 'markedRow must remap to hex row for 0x1008');

    // T6-07: Switching hex -> variable asm restores selection asynchronously when not yet decoded
    viewer.variableRows = Object.freeze([]);
    viewer.select(2, false); // 0x1008 in hex
    viewer.mark(2);
    viewer.setMode('asm');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(viewer.rowAddress(viewer.selectedRow), 0x1008n, 'selectedRow must restore after async variable asm switch');
    assert.equal(viewer.rowAddress(viewer.markedRow), 0x1008n, 'markedRow must restore after async variable asm switch');

    viewer.dispose();
  });
});

test('T6-08/T6-09/T6-10: empty select guard, revealRow visible===1 off-by-one, and scrubber bigRows/dispose cleanup', () => {
  withMockDom(() => {
    const vp = new MockNode('div');
    vp.clientHeight = 24; // visibleRows() === 1
    const rows = new MockNode('div');
    vp.append(rows);
    let selectedCalls = 0;
    const viewer = new CodeViewer({
      viewport: vp,
      rows,
      backend: makeFixedBackend(),
      onSelect: () => { selectedCalls++; },
    });

    // T6-08: select() on empty viewer is a no-op
    viewer.select(0);
    assert.equal(viewer.selectedRow, -1);
    assert.equal(selectedCalls, 0);

    // T6-09: revealRow when visible === 1 scrolls to row itself, not row + 1
    viewer.setRegion({ id: 1, vmAddr: 0x1000n, size: 400n });
    viewer.goToRow(0, 'top');
    viewer.revealRow(5);
    assert.equal(viewer.topRow(), 5, 'revealRow with visible===1 must land on row 5, not row 6');

    // T6-10: scrubber on _bigRows() fixed-width asm lands near end without failing alignment
    const hugeRows = BigInt(Number.MAX_SAFE_INTEGER) + 1000n;
    viewer.setRegion({ id: 2, vmAddr: 0x1000n, size: hugeRows * 4n });
    const track = new MockNode('div');
    track.clientHeight = 200;
    const thumb = new MockNode('div');
    viewer.attachScrubber(track, thumb);
    track.dispatch('pointerdown', { pointerId: 3, pointerType: 'mouse', button: 0, clientY: 200 });
    assert.equal(track.classList.contains('dragging'), true);
    assert.ok(BigInt(viewer.topRow()) > hugeRows - 100n, 'scrubber bottom drag on _bigRows fixed asm must jump near end');

    // T6-10: dispose while dragging removes dragging class
    viewer.dispose();
    assert.equal(track.classList.contains('dragging'), false, 'dispose must clear scrubber dragging class');
  });
});

test('T6-11: view-sync rejects blank/boolean addresses and clears stale highlight on miss', () => {
  const app = {};
  setSyncAddress(app, 0x1000n, '');
  assert.equal(syncAddressFor(app, 0x1000n), null, 'empty string must not map to 0n');
  setSyncAddress(app, 0x1000n, '   ');
  assert.equal(syncAddressFor(app, 0x1000n), null, 'whitespace string must not map to 0n');
  setSyncAddress(app, 0x1000n, false);
  assert.equal(syncAddressFor(app, 0x1000n), null, 'boolean false must not map to 0n');

  const nodes = [
    { id: 'a', addr: 0x1000n, end: '' },
    { id: 'b', addr: 0x1020n, end: 0x1030n },
  ];
  assert.equal(nodeIndexForAddress(nodes, 0x1004n), 0, 'empty node.end must be ignored rather than treated as 0n');

  const root = new MockNode('svg');
  const nA = new MockNode('g'); nA.classList.add('g-node'); nA.setAttribute('data-node-id', 'a');
  root.append(nA);
  highlightGraphNode(root, nodes, 0x1004n);
  assert.equal(nA.classList.contains('g-sync'), true);
  assert.equal(nA.getAttribute('aria-current'), 'true');

  // Unmatched address must clear previous highlight
  const res = highlightGraphNode(root, nodes, 0x0500n);
  assert.equal(res, null);
  assert.equal(nA.classList.contains('g-sync'), false, 'stale .g-sync must be cleared on miss');
  assert.equal(nA.getAttribute('aria-current'), null, 'stale aria-current must be cleared on miss');
});

test('T6-13: dyld runtime navigation does not re-enable button while newer lookup is active', async () => {
  await withMockDom(async ({ bodyEl }) => {
    const prevWorker = globalThis.Worker;
    const prevPrompt = globalThis.prompt;
    const workers = [];
    globalThis.Worker = class FakeWorker {
      constructor() { workers.push(this); }
      postMessage(message) { this.requestId = message.id; }
      terminate() { this.terminated = true; }
    };
    const promptValues = ['0x0', '0x1000', '0x0', '0x2000'];
    globalThis.prompt = () => promptValues.shift() ?? null;

    try {
      const titlebar = new MockNode('div');
      titlebar.className = 'titlebar';
      const openBtn = new MockNode('button');
      openBtn.id = 'btn-open';
      titlebar.append(openBtn);
      bodyEl.append(titlebar);

      const listeners = new Set();
      const state = {
        file: { name: 'cache-a', size: 1024 },
        fileInfo: { formatId: 'dyld-shared-cache' },
        regions: [],
      };
      const app = {
        store: {
          get: (k) => state[k],
          subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          set: (patch) => {
            Object.assign(state, patch);
            for (const fn of listeners) fn(state, patch);
          },
        },
        selectRegion() {},
        goToAddress() { return true; },
        goToFileOffset() {},
      };

      const nav = installDyldRuntimeNavigation(app);
      assert.ok(nav);

      // Start lookup A
      const p1 = nav.button.dispatch('click');
      assert.equal(nav.button.disabled, true);
      assert.equal(workers.length, 1);

      // Switch file -> aborts lookup A synchronously, then immediately start lookup B before A's finally runs
      app.store.set({ file: { name: 'cache-b', size: 2048 } });
      const p2 = nav.button.dispatch('click');
      assert.equal(workers.length, 2);

      // Let lookup A's abort rejection & finally settle
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(nav.button.disabled, true, 'old aborted lookup finally must not re-enable button while lookup B is active');

      // #9993: missing or mismatched IDs cannot finish the current request.
      const reply = { ok:true, result:{ mapped:true, runtimeAddress:'0x2000', unslidAddress:'0x2000', fileOffset:'0' }, cache:{} };
      workers[1].onmessage({data:reply});
      assert.equal(workers[1].terminated,undefined);
      assert.equal(nav.button.disabled,true);
      workers[1].onmessage({data:{...reply,id:workers[1].requestId+1}});
      assert.equal(workers[1].terminated,undefined);
      assert.equal(nav.button.disabled,true);
      workers[1].onmessage({data:{...reply,id:workers[1].requestId}});
      await Promise.all([p1, p2]);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(nav.button.disabled, false, 'button must re-enable after lookup B completes');

      nav.dispose();
    } finally {
      if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker;
      if (prevPrompt === undefined) delete globalThis.prompt; else globalThis.prompt = prevPrompt;
    }
  });
});
