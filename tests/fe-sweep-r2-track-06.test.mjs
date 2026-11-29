import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeViewer } from '../js/viewer.js';
import { installViewerDragReturnGuard } from '../js/ui/viewer-gesture-guard.js';
import { cfgGraph } from '../js/graphview.js';
import { renderGraph } from '../js/graphview-base.js';

class MiniClassList {
  constructor() { this.set = new Set(); }
  add(...names) { for (const n of names) if (n) this.set.add(n); }
  remove(...names) { for (const n of names) this.set.delete(n); }
  toggle(name, force) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.set.add(name); else this.set.delete(name);
    return next;
  }
  contains(name) { return this.set.has(name); }
}

class MiniEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.classList = new MiniClassList();
    this.style = { setProperty() {}, getPropertyValue() { return ''; } };
    this.attrs = new Map();
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = [];
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.clientHeight = 400;
    this.clientWidth = 400;
    this.textContent = '';
  }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
  }
  get className() { return [...this.classList.set].join(' '); }
  setAttribute(k, v) { this.attrs.set(k, String(v)); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  append(...nodes) {
    for (const n of nodes) {
      if (!n || typeof n === 'string') continue;
      n.parentElement = this;
      this.children.push(n);
    }
  }
  appendChild(n) { this.append(n); return n; }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (sel.split(',').some((p) => {
        const s = p.trim();
        return s.startsWith('.') ? cur.classList.contains(s.slice(1)) : cur.tagName === s.toUpperCase();
      })) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 400 }; }
  addEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const signal = typeof opts === 'object' ? opts?.signal : null;
    const rec = { type, fn, capture };
    this.listeners.push(rec);
    if (signal) {
      const off = () => {
        const idx = this.listeners.indexOf(rec);
        if (idx >= 0) this.listeners.splice(idx, 1);
      };
      if (signal.aborted) off();
      else signal.addEventListener('abort', off, { once: true });
    }
  }
  removeEventListener(type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const idx = this.listeners.findIndex((r) => r.type === type && r.fn === fn && r.capture === capture);
    if (idx >= 0) this.listeners.splice(idx, 1);
  }
  dispatch(type, event) {
    let stopped = false;
    const ev = {
      type,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      stopImmediatePropagation() { stopped = true; },
      ...event,
    };
    const ordered = [
      ...this.listeners.filter((r) => r.type === type && r.capture),
      ...this.listeners.filter((r) => r.type === type && !r.capture),
    ];
    for (const rec of ordered) {
      if (stopped) break;
      rec.fn(ev);
    }
    return ev;
  }
}

function withFakeDom(fn, { querySelector = () => null } = {}) {
  const prevDoc = globalThis.document;
  const prevCs = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;

  const docListeners = [];
  const docEl = new MiniEl('html');
  globalThis.document = {
    documentElement: docEl,
    createElement: (tag) => new MiniEl(tag),
    createElementNS: (_ns, tag) => new MiniEl(tag),
    createTextNode: (t) => ({ nodeValue: t }),
    querySelector,
    addEventListener(type, fn) { docListeners.push({ type, fn }); },
    removeEventListener(type, fn) {
      const i = docListeners.findIndex((r) => r.type === type && r.fn === fn);
      if (i >= 0) docListeners.splice(i, 1);
    },
    dispatchKey(event) {
      for (const r of [...docListeners]) if (r.type === 'keydown') r.fn(event);
    },
  };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '24' });
  const rafQueue = [];
  globalThis.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  globalThis.cancelAnimationFrame = () => {};

  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()();
  };

  try {
    return fn({ flushRaf });
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevCs;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
}

test('[R2-T6-01] drag-return guard suppresses trailing click on .tok-target even after >450ms pause', () => {
  withFakeDom(() => {
    const vp = new MiniEl('div');
    const rows = new MiniEl('div');
    let jumped = 0;
    const viewer = new CodeViewer({
      viewport: vp,
      rows,
      backend: { peek: () => null, request() {}, disassembleAt: async () => ({ instructions: [] }) },
      onJumpTarget: () => { jumped += 1; },
    });
    viewer.totalRows = 10;
    viewer.totalRowsBig = 10n;
    installViewerDragReturnGuard(viewer);

    const rowEl = new MiniEl('div');
    rowEl.classList.add('row');
    rowEl._row = 3;
    const targetEl = new MiniEl('span');
    targetEl.classList.add('tok-target');
    targetEl.dataset.targetAddr = '0x1000';
    rowEl.append(targetEl);

    const realNow = Date.now;
    let fakeNow = 10_000;
    Date.now = () => fakeNow;
    try {
      vp.dispatch('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 50, target: targetEl });
      vp.dispatch('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 80, target: targetEl });
      // Pause > 450ms before releasing back on the original token
      fakeNow += 600;
      vp.dispatch('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 50, target: targetEl });
      // Browser fires click immediately after pointerup
      vp.dispatch('click', { target: targetEl });
    } finally {
      Date.now = realNow;
      viewer.dispose();
    }
    assert.equal(jumped, 0, 'drag-return must not trigger a target jump on trailing click');
  });
});

test('[R2-T6-02] Escape clears register highlight when only a parked sheet exists, but yields to open popovers', () => {
  let matchedSelector = null;
  let openOverlay = false;
  withFakeDom(() => {
    const vp = new MiniEl('div');
    const rows = new MiniEl('div');
    const viewer = new CodeViewer({
      viewport: vp,
      rows,
      backend: { peek: () => null, request() {}, disassembleAt: async () => ({ instructions: [] }) },
    });
    viewer.setHighlightedReg('x0');
    assert.equal(viewer.highlightedReg, 'x0');

    // No open overlay (parked sheet ignored by :not(.parked)) -> Escape clears highlight
    let prevented = false;
    globalThis.document.dispatchKey({ key: 'Escape', defaultPrevented: false, preventDefault() { prevented = true; } });
    assert.equal(viewer.highlightedReg, null);
    assert.equal(prevented, true);
    assert.ok(matchedSelector.includes('.sheet:not(.parked)'));
    assert.ok(matchedSelector.includes('.hex-popover:not([data-open="false"])'));

    // Open overlay present -> Escape does NOT clear highlight
    viewer.setHighlightedReg('x1');
    openOverlay = true;
    globalThis.document.dispatchKey({ key: 'Escape', defaultPrevented: false, preventDefault() {} });
    assert.equal(viewer.highlightedReg, 'x1');
    viewer.dispose();
  }, {
    querySelector: (sel) => {
      matchedSelector = sel;
      return openOverlay ? {} : null;
    },
  });
});

test('[R2-T6-03] setMode remaps/clears range selection even when a marked row exists on variable-width targets', () => {
  withFakeDom(() => {
    const vp = new MiniEl('div');
    const rows = new MiniEl('div');
    const viewer = new CodeViewer({
      viewport: vp,
      rows,
      backend: {
        platformInfo: { capability: { architecture: 'x86_64', fixedInstructionSize: null, decode: 'supported' } },
        peek: () => null,
        request() {},
        disassembleAt: async () => ({ instructions: [] }),
      },
    });
    const region = {
      id: 'text',
      vmAddr: 0x1000n,
      size: 0x100n,
      exec: true,
      disasm: true,
      capability: { architecture: 'x86_64', fixedInstructionSize: null, decode: 'supported' },
    };
    viewer.mode = 'hex';
    viewer.setRegion(region);
    viewer.mark(1);
    viewer.beginRange(4);
    viewer.extendTo(8);
    assert.equal(viewer.rangeMode, true);
    assert.equal(viewer.selAnchor, 4);
    assert.equal(viewer.selFocus, 8);

    // Switch hex -> variable-width asm (variableRows is empty so rows cannot remap yet)
    viewer.setMode('asm');
    assert.equal(viewer.selAnchor, -1, 'stale hex selAnchor must be cleared');
    assert.equal(viewer.selFocus, -1, 'stale hex selFocus must be cleared');
    assert.equal(viewer.rangeMode, false, 'stale rangeMode must be cleared');
    assert.ok(viewer._pendingAddressTarget && viewer._pendingAddressTarget.mark === true, 'marked address should still be queued for deferred restore');
    viewer.dispose();
  });
});

test('[R2-T6-04] graphview canonicalCfgGraph ignores blank, boolean, and negative addresses instead of coercing to 0x0', () => {
  const model = {
    startAddress: 0x401000n,
    blocks: [
      { semanticBlockId: 'b0', origin: { address: '', virtualAddress: 0x401000n }, insts: [{ address: '   ', mnemonic: 'nop', operands: '' }] },
      { semanticBlockId: 'b1', origin: { address: false, virtualAddress: -16n, vmAddress: 0x401020n }, insts: [{ address: null, mnemonic: 'ret', operands: '' }] },
    ],
    __canonicalCfg: {
      entryBlockId: 'b0',
      blocks: [
        { id: 'b0', successors: [{ to: 'b1', kind: 'fallthrough' }] },
        { id: 'b1', successors: [] },
      ],
    },
  };
  const g = cfgGraph(model, {});
  assert.equal(g.nodes[0].addr, 0x401000n);
  assert.equal(g.nodes[0].title, '0x401000');
  assert.equal(g.nodes[1].addr, 0x401020n);
  assert.equal(g.nodes[1].title, '0x401020');
});

test('[R2-T6-05] graphview-base wheel handler does not zoom on Ctrl/Meta + zero deltaY', () => {
  withFakeDom(({ flushRaf }) => {
    const wrap = renderGraph([{ id: 'n1', title: '0x1000', lines: ['nop'] }], [], {});
    flushRaf(); // initial fit()
    const svg = wrap.children.find((c) => c.tagName === 'SVG');
    const widthBefore = svg.getAttribute('width');
    const heightBefore = svg.getAttribute('height');

    const ev = wrap.dispatch('wheel', { ctrlKey: true, metaKey: false, deltaX: 25, deltaY: 0, clientX: 100, clientY: 100 });
    flushRaf();

    assert.equal(ev.defaultPrevented, true);
    assert.equal(svg.getAttribute('width'), widthBefore, 'zero deltaY must not zoom width');
    assert.equal(svg.getAttribute('height'), heightBefore, 'zero deltaY must not zoom height');
    wrap.dispose();
  });
});
