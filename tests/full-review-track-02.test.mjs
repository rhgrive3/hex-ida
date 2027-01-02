import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { setLang, lang } from '../js/i18n.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { createTypeEditPopoverController, renderTypeEditPopover } from '../js/ui/type-edit-popover.js';
import { CodeViewer } from '../js/viewer.js';
import { renderGraph } from '../js/graphview-base.js';
import { scrollStrip } from '../js/ui/primitives.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function createMockElement(tag, doc) {
  const attrs = new Map();
  const listeners = new Map();
  const children = [];
  const classSet = new Set();
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    nodeType: 1,
    ownerDocument: doc,
    parentNode: null,
    get parentElement() { return this.parentNode; },
    get isConnected() {
      let p = this;
      while (p) {
        if (p === doc.body || p === doc.documentElement) return true;
        p = p.parentNode;
      }
      return false;
    },
    children,
    get childNodes() { return children; },
    style: {
      setProperty(k, v) { this[k] = v; },
      getPropertyValue(k) { return this[k] || ''; },
    },
    dataset: {},
    value: '',
    checked: false,
    disabled: false,
    hidden: false,
    tabIndex: 0,
    scrollLeft: 0,
    scrollTop: 0,
    clientWidth: 400,
    clientHeight: 300,
    scrollWidth: 400,
    scrollHeight: 300,
    _text: '',
    get textContent() {
      if (children.length) return children.map((c) => c.textContent ?? c.nodeValue ?? '').join('');
      return this._text;
    },
    set textContent(v) {
      children.length = 0;
      this._text = v == null ? '' : String(v);
    },
    get className() { return [...classSet].join(' '); },
    set className(v) {
      classSet.clear();
      for (const c of String(v || '').split(/\s+/).filter(Boolean)) classSet.add(c);
    },
    classList: {
      add(...cs) { for (const c of cs) if (c) classSet.add(c); },
      remove(...cs) { for (const c of cs) classSet.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (classSet.has(c)) { classSet.delete(c); return false; }
          classSet.add(c); return true;
        }
        if (force) classSet.add(c); else classSet.delete(c);
        return Boolean(force);
      },
      contains(c) { return classSet.has(c); },
    },
    setAttribute(k, v) {
      const sv = String(v);
      attrs.set(k, sv);
      if (k === 'class') this.className = sv;
      if (k === 'id') this.id = sv;
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    appendChild(child) {
      if (!child) return child;
      if (child.nodeType === 11 && Array.isArray(child.children)) {
        for (const c of [...child.children]) this.appendChild(c);
        return child;
      }
      if (child.parentNode && child.parentNode !== this && typeof child.remove === 'function') child.remove();
      child.parentNode = this;
      children.push(child);
      return child;
    },
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          children.push({ nodeType: 3, nodeValue: n, textContent: n, parentNode: this, remove() {} });
        } else if (n) {
          this.appendChild(n);
        }
      }
    },
    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        if (!n) continue;
        n.parentNode = this;
        children.unshift(n);
      }
    },
    replaceChildren(...nodes) {
      for (const c of children) c.parentNode = null;
      children.length = 0;
      this.append(...nodes);
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    addEventListener(type, fn, opts) {
      if (opts?.signal?.aborted) return;
      if (!listeners.has(type)) listeners.set(type, new Set());
      const set = listeners.get(type);
      set.add(fn);
      if (opts?.signal) opts.signal.addEventListener('abort', () => set.delete(fn), { once: true });
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(typeOrEv, extra = {}) {
      const ev = typeof typeOrEv === 'string'
        ? { type: typeOrEv, target: this, currentTarget: this, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, defaultPrevented: false, ...extra }
        : typeOrEv;
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
      return !ev.defaultPrevented;
    },
    click() { this.dispatchEvent('click'); },
    focus() {},
    blur() {},
    setPointerCapture() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight }; },
    closest(sel) {
      let p = this;
      while (p && p.nodeType === 1) {
        if (sel.startsWith('.') && p.classList.contains(sel.slice(1))) return p;
        p = p.parentNode;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (c.nodeType === 1) {
            const match = sel.split(',').some((part) => {
              const s = part.trim();
              if (s.startsWith('.')) return c.classList.contains(s.slice(1));
              if (s.startsWith('[')) {
                const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(s);
                return m ? (m[2] == null ? c.getAttribute(m[1]) != null : c.getAttribute(m[1]) === m[2]) : false;
              }
              return c.tagName.toLowerCase() === s.toLowerCase();
            });
            if (match) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
  };
  return el;
}

function createMockDoc() {
  const doc = {
    body: null,
    documentElement: null,
    activeElement: null,
    createElement(tag) { return createMockElement(tag, doc); },
    createElementNS(_ns, tag) { return createMockElement(tag, doc); },
    createTextNode(t) { return { nodeType: 3, nodeValue: String(t ?? ''), textContent: String(t ?? ''), parentNode: null, remove() {} }; },
    createDocumentFragment() {
      const frag = createMockElement('#fragment', doc);
      frag.nodeType = 11;
      return frag;
    },
    getElementById(id) {
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.nodeType === 1) {
            if (c.id === id) return c;
            const hit = walk(c);
            if (hit) return hit;
          }
        }
        return null;
      };
      return walk(doc.body);
    },
    querySelector(sel) { return doc.body.querySelector(sel); },
    querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = createMockElement('html', doc);
  doc.body = createMockElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

/* ── T2-1: v6 popovers mount to DOM, closeBtn cleanup, CSS & i18n ── */
test('T2-1: V6Workbench mounts all 4 popovers into container, closeBtn cleans up, and pick() i18n switches', () => {
  const prevLang = lang();
  try {
    const doc = createMockDoc();
    const wb = new V6Workbench(null);

    setLang('ja');
    const res1 = wb.openTypeEditPopover({ va: 0x1000n, name: 'fn_a' }, { document: doc, container: doc.body });
    assert.equal(res1.mounted, true);
    assert.equal(doc.body.children.includes(res1.view.element), true, 'type-edit popover must be mounted in container');
    assert.equal(res1.view.element.querySelector('.hex-popover-title').textContent, '型を編集（Y）');
    res1.view.element.querySelector('.hex-popover-close').click();
    assert.equal(wb.getActivePopoverKind(), null, 'closeBtn must clear active popover kind');
    assert.equal(doc.body.children.includes(res1.view.element), false, 'closeBtn must remove element from DOM');

    setLang('en');
    const res2 = wb.openManualRecoveryPopover({ va: 0x2000n }, { document: doc, container: doc.body });
    assert.equal(doc.body.children.includes(res2.view.element), true, 'manual-recovery popover must be mounted');
    assert.equal(res2.view.element.querySelector('.hex-popover-title').textContent, 'Manual Recovery');
    res2.view.element.querySelector('.hex-popover-close').click();
    assert.equal(wb.getActivePopoverKind(), null);
    assert.equal(doc.body.children.includes(res2.view.element), false);

    const res3 = wb.openSlicePanel({ va: 0x3000n }, { document: doc, container: doc.body });
    assert.equal(doc.body.children.includes(res3.view.element), true, 'slice-panel drawer must be mounted');
    assert.equal(res3.view.element.querySelector('.hex-drawer-title').textContent, 'Value Slice');
    res3.view.element.querySelector('.hex-drawer-close').click();
    assert.equal(wb.getActivePopoverKind(), null);
    assert.equal(doc.body.children.includes(res3.view.element), false);

    const res4 = wb.openExportInteropModal({ document: doc, container: doc.body });
    assert.equal(doc.body.children.includes(res4.view.element), true, 'export-interop modal must be mounted');
    assert.equal(res4.view.element.querySelector('.hex-modal-title').textContent, 'Export / Import Interop');
    res4.view.element.querySelector('.hex-modal-close').click();
    assert.equal(wb.getActivePopoverKind(), null);
    assert.equal(doc.body.children.includes(res4.view.element), false);

    // Direct renderer mount without V6Workbench
    let directClosed = 0;
    const directCtrl = createTypeEditPopoverController();
    directCtrl.openForTarget({ kind: 'function', va: '0x1000', name: 'f', currentType: 'int (void)' });
    const directView = renderTypeEditPopover(directCtrl, { document: doc, container: doc.body, onClose: () => { directClosed++; } });
    assert.equal(doc.body.children.includes(directView.element), true);
    directView.element.querySelector('.hex-popover-close').click();
    assert.equal(directClosed, 1);
    assert.equal(doc.body.children.includes(directView.element), false);

    // CSS definitions & hasOverlay inclusion
    const compCss = readText('css/components.css');
    for (const sel of ['.hex-popover', '.hex-drawer', '.hex-modal', '.hex-validation-status.is-valid', '.hex-validation-status.is-invalid']) {
      assert.equal(compCss.includes(sel), true, `css/components.css must define ${sel}`);
    }
    const productBaseSrc = readText('js/ui/product-base.js');
    assert.match(productBaseSrc, /hasOverlay[\s\S]*\.hex-popover[\s\S]*\.hex-drawer[\s\S]*\.hex-modal/);
  } finally {
    setLang(prevLang);
  }
});

/* ── T2-H1: CodeViewer _bigRows() BigInt vs Number comparison ── */
test('T2-H1: CodeViewer _paintBase applies .hit / .sel-first / .sel-last when row is BigInt and markedRow/sel are Number', () => {
  const prevDoc = globalThis.document;
  const prevGetCS = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const doc = createMockDoc();
  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const vp = doc.createElement('div');
    const rowsEl = doc.createElement('div');
    const viewer = new CodeViewer({
      viewport: vp,
      rows: rowsEl,
      backend: { peek: () => null, request: () => {}, disassembleAt: async () => ({ instructions: [] }) },
    });
    viewer.region = { id: 'r1', vmAddr: 0x1000n, size: BigInt(Number.MAX_SAFE_INTEGER) * 8n, disasm: true };
    viewer._setTotalRows(BigInt(Number.MAX_SAFE_INTEGER) + 100n);
    viewer.selAnchor = 0;
    viewer.selFocus = 2;
    viewer._selLo = 0;
    viewer._selHi = 2;
    viewer.markedRow = 0;

    viewer._ensurePool(2);
    viewer._paintBase(viewer.pool[0], 0n, 0, 0x1000n, new Uint8Array([0, 0, 0, 0]), 'nop', '', null);
    viewer._paintBase(viewer.pool[1], 2n, 48, 0x1008n, new Uint8Array([0, 0, 0, 0]), 'nop', '', null);

    assert.equal(viewer.pool[0].classList.contains('hit'), true, 'row 0n must match markedRow 0');
    assert.equal(viewer.pool[0].classList.contains('sel'), true, 'row 0n must be selected');
    assert.equal(viewer.pool[0].classList.contains('sel-first'), true, 'row 0n must get sel-first');
    assert.equal(viewer.pool[1].classList.contains('sel-last'), true, 'row 2n must get sel-last');
    viewer.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGetCS;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

test('REG-SELECTION-GESTURE: a late click must not reselect a register after a newer selection', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const vp = { addEventListener(type, fn) { this[type] = fn; } };
  const selected = [];
  const viewer = Object.assign(Object.create(CodeViewer.prototype), {
    vp, totalRows: 10, select(row) { selected.push(row); },
    setHighlightedReg(reg) { this.highlightedReg = reg; },
  });
  viewer._bindPointer();
  const target = { dataset: { reg: 'x29' }, closest: s => s === '.row' ? { _row: 3 } : target };
  const event = { target, pointerType: 'touch', pointerId: 1, detail: 1 };
  vp.pointerdown(event);
  vp.pointerup(event);
  viewer.select(4);
  t.mock.timers.tick(606);
  vp.click(event);
  assert.deepEqual(selected, [3, 4]);
  assert.equal(viewer.highlightedReg, 'x29');
  vp.click({ target, detail: 0 });
  assert.deepEqual(selected, [3, 4, 3]);
  assert.equal(viewer.highlightedReg, null);
});

/* ── T2-H2: Variable-length goToFunction triggers analyzeFunctionAt + deferred selection ── */
test('T2-H2: CodeViewer.selectAddressWhenReady defers selection until variable rows arrive and app.js goToFunction runs analyzeFunctionAt', () => {
  const prevDoc = globalThis.document;
  const prevGetCS = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const doc = createMockDoc();
  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const vp = doc.createElement('div');
    const rowsEl = doc.createElement('div');
    const viewer = new CodeViewer({
      viewport: vp,
      rows: rowsEl,
      backend: { peek: () => null, request: () => {}, disassembleAt: async () => ({ instructions: [] }) },
    });
    viewer.region = { id: 'x86', vmAddr: 0x400000n, size: 0x10000n, disasm: true, capability: { architecture: 'x86_64', fixedInstructionSize: null } };
    viewer.mode = 'asm';
    viewer.variableRows = Object.freeze([]);

    const applied = [];
    const immediate = viewer.selectAddressWhenReady(0x401000n, { select: true, mark: true, onApplied: (r) => applied.push(r) });
    assert.equal(immediate, false, 'must defer when row is not yet decoded');

    viewer.variableRows = Object.freeze([{ address: 0x401000n, length: 3, bytes: new Uint8Array([0x90, 0x90, 0x90]), mnemonic: 'nop', opStr: '' }]);
    viewer.totalRows = 1;
    viewer.totalRowsBig = 1n;
    assert.equal(viewer._applyPendingAddressTarget(), true);
    assert.deepEqual(applied, [0]);
    assert.equal(viewer.selectedRow, 0);
    assert.equal(viewer.markedRow, 0);

    // REG-SELECTION-GENERATION: a tap before the next decode completes
    // supersedes the delayed jump, even when the user reselects row 0.
    assert.equal(viewer.selectAddressWhenReady(0x401003n, { mark: true, onApplied: r => applied.push(r) }), false);
    viewer.select(0);
    viewer.variableRows = Object.freeze([...viewer.variableRows, { address: 0x401003n, length: 1 }]);
    viewer.totalRows = 2;
    viewer.totalRowsBig = 2n;
    assert.equal(viewer._applyPendingAddressTarget(), false);
    assert.deepEqual(applied, [0]);
    assert.equal(viewer.selectedRow, 0);
    assert.equal(viewer.markedRow, 0);

    const appSrc = readText('js/app.js');
    assert.match(appSrc, /goToFunction\(addr\)[\s\S]*selectAddressWhenReady[\s\S]*this\.analyzeFunctionAt\(addr\)/);
    viewer.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGetCS;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

/* ── T2-H3: app.js onKey blocks shortcuts during typing / overlay & Escape closes v6 popover ── */
test('T2-H3: app.js onKey suppresses Cmd/Ctrl+F and viewer shortcuts while typing or overlay is open', () => {
  const appSrc = readText('js/app.js');
  const onKeyBlock = appSrc.slice(appSrc.indexOf('onKey(e) {'), appSrc.indexOf('layout() {'));
  const escapeIdx = onKeyBlock.indexOf("if (e.key === 'Escape')");
  const overlayIdx = onKeyBlock.indexOf('const hasOverlay = Boolean(');
  const guardIdx = onKeyBlock.indexOf('if (hasOverlay || typing) return;');
  const cmdFIdx = onKeyBlock.indexOf("e.key === 'f' || e.key === 'F'");
  const cmdGIdx = onKeyBlock.indexOf("e.key === 'g' || e.key === 'G'");
  assert.ok(escapeIdx >= 0 && overlayIdx > escapeIdx && guardIdx > overlayIdx, 'hasOverlay/typing guard must immediately follow Escape handling');
  assert.ok(guardIdx < cmdFIdx && guardIdx < cmdGIdx, 'hasOverlay/typing guard must precede Cmd/Ctrl+F and Cmd/Ctrl+G');
  assert.equal(onKeyBlock.includes('this.v6?.getActivePopoverKind?.()'), true, 'Escape must close active v6 popover');
  assert.equal(onKeyBlock.includes('.hex-popover'), true, 'hasOverlay must include v6 popovers');
});

/* ── T2-H4: GraphView pinch release re-anchors remaining pointer without warp ── */
test('T2-H4: GraphView pinch-to-single-finger release re-anchors remaining pointer without pan warp', () => {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const doc = createMockDoc();
  const rafQueue = [];
  globalThis.document = doc;
  globalThis.requestAnimationFrame = (fn) => { rafQueue.push(fn); return rafQueue.length; };
  globalThis.cancelAnimationFrame = () => {};
  try {
    const wrap = renderGraph([{ id: 'n1', title: '0x1000', lines: ['nop'] }], [], {});
    wrap.scrollLeft = 200;
    wrap.scrollTop = 200;
    const flushRaf = () => { while (rafQueue.length) rafQueue.shift()(); };
    // Drain initial fit RAF and reset scroll
    flushRaf();
    wrap.scrollLeft = 200;
    wrap.scrollTop = 200;

    // 2-finger pinch: finger 1 at (100,100), finger 2 at (250,250)
    wrap.dispatchEvent('pointerdown', { pointerId: 1, clientX: 100, clientY: 100, target: wrap });
    wrap.dispatchEvent('pointerdown', { pointerId: 2, clientX: 250, clientY: 250, target: wrap });
    // Release finger 1 first, leaving finger 2 at (250,250)
    wrap.dispatchEvent('pointerup', { pointerId: 1, clientX: 100, clientY: 100, target: wrap });
    // Move finger 2 by only +5px
    wrap.dispatchEvent('pointermove', { pointerId: 2, clientX: 255, clientY: 255, target: wrap });
    flushRaf();

    // Delta should be -5px, NOT -(255 - 100) = -155px
    assert.equal(wrap.scrollLeft, 195, 'scrollLeft must pan by -5px without warping to finger 1 origin');
    assert.equal(wrap.scrollTop, 195, 'scrollTop must pan by -5px without warping to finger 1 origin');
    wrap.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

/* ── T2-H5: product-base.js tabRenderScope & all 3 renderGraph wraps disposed ── */
test('T2-H5: product-base.js tracks all 3 renderGraph calls and uses createChildTaskScope for tab refreshes', () => {
  const src = readText('js/ui/product-base.js');
  assert.equal((src.match(/\brenderGraph\(/g) || []).length, 3);
  assert.equal((src.match(/trackGraphWrap\(renderGraph\(/g) || []).length, 2, 'both flow graph renders are tracked inline');
  assert.match(src, /const graphWrap = renderGraph\([^;]+;\s*try \{[^}]*content\.replaceChildren\(shell\);\s*\} catch \(error\) \{[^}]*graphWrap\.dispose\(\);\s*throw error;\s*\}\s*disposeGraphWraps\(\);\s*trackGraphWrap\(graphWrap\);/,
    'Calls disposes an uncommitted graph on failure and only transfers ownership after display');
  assert.equal(src.includes('const tabRenderScope = createChildTaskScope(routeSignal);'), true);
  assert.equal(src.includes("tabRenderScope.abort('function-workspace-disposed');"), true);
  assert.equal(src.includes('disposeGraphWraps();'), true);
});

/* ── T2-M1: product-hardened.js early return before bookmarks.subscribe ── */
test('T2-M1: product-hardened.js checks !fileInfo before subscribing to app.bookmarks', () => {
  const src = readText('js/ui/product-hardened.js');
  const fnStart = src.indexOf('function renderCanonicalFunctionOverview');
  const fnBlock = src.slice(fnStart, fnStart + 2500);
  const unboundIdx = fnBlock.indexOf("if (!app.store?.get?.('fileInfo'))");
  const subIdx = fnBlock.indexOf('app.bookmarks?.subscribe');
  assert.ok(unboundIdx >= 0 && subIdx >= 0 && unboundIdx < subIdx, '!fileInfo early return must precede bookmarks.subscribe');
  assert.equal(fnBlock.includes("markMission(app, 'open-function', address)"), true, 'must preserve markMission hook');
  assert.equal(fnBlock.includes('libraryInfoAt(app, address)'), true, 'must preserve libraryInfoAt hook');
});

/* ── T2-M2: openFile / selectSlice epoch check after restoreDeltaSession ── */
test('T2-M2: app.js openFile and selectSlice verify epoch and sliceIndex after restoreDeltaSession', () => {
  const src = readText('js/app.js');
  assert.match(
    src,
    /await this\.restoreDeltaSession\(openEpoch, sliceIndex\);[\s\S]{0,120}if \(openEpoch !== this\.backend\.gen \|\| this\.store\.get\('sliceIndex'\) !== sliceIndex\) return false;/,
  );
  assert.match(
    src,
    /await this\.restoreDeltaSession\(epoch, index\);[\s\S]{0,120}if \(epoch !== this\.backend\.gen \|\| this\.store\.get\('sliceIndex'\) !== index\) return false;/,
  );
});

/* ── T2-M3: panels-base.js showFunctions closed & abort guard ── */
test('T2-M3: panels-base.js showFunctions guards closed sheet and AbortError after ensureFunctions', () => {
  const src = readText('js/panels-base.js');
  const fnBlock = src.slice(src.indexOf('export function showFunctions(app)'), src.indexOf('export function showFunctionSummary(app, row)'));
  assert.equal(fnBlock.includes('let closed = false;'), true);
  assert.equal(fnBlock.includes('if (closed || sheet.root.isConnected === false) return;'), true);
  assert.match(fnBlock, /err\?\.name === 'AbortError'/);
});

/* ── T2-M4: IME Enter guard across all 10 text input handlers ── */
test('T2-M4: all text input Enter keydown handlers guard IME composition (isComposing || keyCode === 229)', () => {
  const exactCounts = [
    ['js/ui/panels/search.js', 1],
    ['js/ui/panels/navigation.js', 1],
    ['js/ui/panels/class-tree.js', 1],
    ['js/ui/product-base.js', 3],
    ['js/panels-base.js', 3],
    ['js/ui/decompiler-provenance.js', 1],
  ];
  let total = 0;
  for (const [file, minCount] of exactCounts) {
    const matches = readText(file).match(/isComposing\s*\|\|\s*[a-zA-Z_$][\w$]*\.keyCode\s*===\s*229/g) || [];
    assert.ok(matches.length >= minCount, `${file} must have >= ${minCount} IME Enter guards, found ${matches.length}`);
    total += matches.length;
  }
  assert.ok(total >= 10, `expected at least 10 IME Enter guards across Track 2 files, found ${total}`);
  const pb = readText('js/ui/product-base.js');
  // REG-BOOKMARK-MULTILINE: ordinary single-line Enter still saves, but
  // multiline text must allow a newline. Ctrl/Cmd+Enter explicitly saves;
  // composing Enter (including keyCode 229) must never submit either field.
  assert.match(pb, /input\.addEventListener\('keydown',\s*\(e\)\s*=>\s*\{\s*if\s*\(e\.isComposing \|\| e\.keyCode === 229\) return;\s*if \(e\.key === 'Enter' && \(!multiline \|\| e\.ctrlKey \|\| e\.metaKey\)\)\s*\{\s*e\.preventDefault\?\.\(\);\s*save\(\);\s*\}\s*\}\);/);
  assert.match(pb, /findInput\.addEventListener\('keydown',\s*\(event\)\s*=>\s*\{\s*if\s*\(event\.isComposing \|\| event\.keyCode === 229\) return;/);
  const panels = readText('js/panels-base.js');
  const goMatches = panels.match(/input\.addEventListener\('keydown',\s*\(e\)\s*=>\s*\{\s*if\s*\(e\.isComposing \|\| e\.keyCode === 229\) return; if \(e\.key === 'Enter'\) go\(\); \}\);/g) || [];
  assert.equal(goMatches.length, 2, 'panels-base.js must guard both go() Enter handlers');
});

/* ── T2-M5: scrollStrip ResizeObserver disconnect & screen dispose wiring ── */
test('T2-M5: scrollStrip.disposeScrollStrip disconnects ResizeObserver and product screens invoke it on dispose', () => {
  const prevRO = globalThis.ResizeObserver;
  const prevRaf = globalThis.requestAnimationFrame;
  let disconnected = 0;
  globalThis.ResizeObserver = class {
    observe() {}
    disconnect() { disconnected++; }
  };
  globalThis.requestAnimationFrame = () => 1;
  try {
    const doc = createMockDoc();
    const root = doc.createElement('div');
    scrollStrip(root);
    root.disposeScrollStrip();
    assert.equal(disconnected, 1, 'disposeScrollStrip must disconnect ResizeObserver');
    assert.equal(readText('js/ui/product-base.js').includes('scopes.disposeScrollStrip?.();'), true);
    assert.equal(readText('js/ui/product-base.js').includes('tabbar.disposeScrollStrip?.();'), true);
    assert.equal(readText('js/ui/product-hardened.js').includes('tabbar.disposeScrollStrip?.();'), true);
    assert.equal(readText('js/ui/product-hardened.js').includes('scopes.disposeScrollStrip?.();'), true);
  } finally {
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

/* ── T2-M6: class-tree.js clear & empty input reset focused folder view ── */
test('T2-M6: class-tree.js resets focused folder view on clear button and empty input', () => {
  const src = readText('js/ui/panels/class-tree.js');
  const clearIdx = src.indexOf('class-tree-clear-btn');
  const clearBlock = src.slice(clearIdx, clearIdx + 220);
  assert.equal(clearBlock.includes('if (isFocusedFolderView) resetToRootTree();'), true);
  const inputIdx = src.indexOf("searchInput.addEventListener('input'");
  const inputBlock = src.slice(inputIdx, inputIdx + 320);
  assert.equal(inputBlock.includes('if (isFocusedFolderView) resetToRootTree();'), true);
});

/* ── T2-M7: navigation.js showSearch falls back from unsupported searchKind ('unified') ── */
test('T2-M7: navigation.js showSearch normalizes unsupported searchKind to asm', () => {
  const src = readText('js/ui/panels/navigation.js');
  assert.match(src, /const rawKind = app\.store\.get\("searchKind"\) \|\| "asm";[\s\S]*includes\(rawKind\) \? rawKind : "asm"/);
  assert.match(src, /const safeKind = chipEls\.has\(k\) \? k : "asm";/);
});

/* ── T2-M8: function-analysis.js uses isJa() and pick() instead of hardcoded Japanese ── */
test('T2-M8: function-analysis.js avoids ja:true and provides English labels via pick()/COMPLETENESS_EN', () => {
  const src = readText('js/ui/panels/function-analysis.js');
  assert.equal(src.includes('ja:true'), false, 'must not hardcode ja:true');
  assert.equal(src.includes('ja:isJa()'), true, 'must pass ja:isJa()');
  assert.equal(src.includes('COMPLETENESS_EN'), true, 'must define English completeness labels');
});

/* ── T2-L1: viewer.js variable-asm top boundary scroll notice & upward navigation ── */
test('T2-L1: viewer.js scrollByRows notifies on non-proven previousBoundary without leaving stale variableError', async () => {
  const prevDoc = globalThis.document;
  const prevGetCS = globalThis.getComputedStyle;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCaf = globalThis.cancelAnimationFrame;
  const doc = createMockDoc();
  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const notices = [];
    const vp = doc.createElement('div');
    const rowsEl = doc.createElement('div');
    const viewer = new CodeViewer({
      viewport: vp,
      rows: rowsEl,
      backend: { peek: () => null, request: () => {}, disassembleAt: async () => ({ instructions: [] }) },
      onVariableBoundaryNotice: (n) => notices.push(n),
    });
    viewer.region = { id: 'x86', vmAddr: 0x400000n, size: 0x10000n, disasm: true, capability: { architecture: 'x86_64', fixedInstructionSize: null } };
    viewer.mode = 'asm';
    viewer.variableRows = Object.freeze([{ address: 0x401000n, length: 1, bytes: new Uint8Array([0x90]), mnemonic: 'nop', opStr: '' }]);
    viewer.totalRows = 1;
    viewer.totalRowsBig = 1n;
    viewer.variableIndex.previousBoundary = async () => ({ status: 'ambiguous' });

    viewer.scrollByRows(-3);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(notices.length, 1);
    assert.equal(notices[0].status, 'ambiguous');
    assert.equal(viewer.variableError, null, 'must not leave hidden variableError when variableRows is non-empty');
    viewer.dispose();
  } finally {
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevGetCS;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCaf;
  }
});

/* ── T2-L2: settings.js uses lang() === key ── */
test('T2-L2: settings.js checks active language via lang() === key rather than prefs.lang || "ja"', () => {
  const src = readText('js/ui/panels/settings.js');
  assert.equal(src.includes('import { t, lang } from "../../i18n.js";'), true);
  assert.equal(src.includes('right: lang() === key ? "✓" : "",'), true);
  assert.equal(src.includes('app.prefs.lang || "ja"'), false);
});

/* ── T2-L3: css/app.css defines missing banner/nav/#st-auto classes & app.js removes inline display ── */
test('T2-L3: css/app.css defines integrity-banner/nav/st-auto classes and app.js avoids inline display on #st-auto', () => {
  const appCss = readText('css/app.css');
  for (const sel of ['.integrity-banner-body', '.integrity-banner-close', '.nav-history-btn', '.nav-crumbs', '.nav-sep', '.st-auto', '.st-auto[hidden]']) {
    assert.equal(appCss.includes(sel), true, `css/app.css must define ${sel}`);
  }
  const appSrc = readText('js/app.js');
  const stAutoIdx = appSrc.indexOf("wrap.id = 'st-auto'");
  const stAutoBlock = appSrc.slice(stAutoIdx, stAutoIdx + 300);
  assert.equal(stAutoBlock.includes("wrap.style.display = 'inline-flex'"), false, '#st-auto must not override [hidden] with inline display');
});
