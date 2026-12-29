import test from 'node:test';
import assert from 'node:assert/strict';

import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import {
  createTypeEditPopoverController,
  renderTypeEditPopover,
} from '../js/ui/type-edit-popover.js';
import {
  createManualRecoveryPopoverController,
  renderManualRecoveryPopover,
} from '../js/ui/manual-recovery-popover.js';
import {
  createExportInteropController,
  renderExportInteropModal,
} from '../js/ui/export-interop.js';
import { encodeBinExport2 } from '../js/ui/binexport2-writer.js';

function createMockElement(tag, doc) {
  const attrs = new Map();
  const listeners = new Map();
  let _value = '';
  let _className = '';
  const el = {
    tagName: tag.toUpperCase(),
    ownerDocument: doc,
    parentNode: null,
    children: [],
    disabled: false,
    hidden: false,
    checked: false,
    type: '',
    textContent: '',
    style: {},
    dataset: {},
    get className() { return _className; },
    set className(v) { _className = String(v ?? ''); },
    classList: {
      add(...cls) {
        const set = new Set(_className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.add(c);
        _className = [...set].join(' ');
      },
      remove(...cls) {
        const set = new Set(_className.split(/\s+/).filter(Boolean));
        for (const c of cls) set.delete(c);
        _className = [...set].join(' ');
      },
      contains(c) { return _className.split(/\s+/).filter(Boolean).includes(c); },
    },
    get value() { return _value; },
    set value(v) { _value = String(v ?? ''); },
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    get firstChild() { return this.children[0] ?? null; },
    get childNodes() { return this.children; },
    setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === 'string') { this.textContent += n; continue; }
        this.appendChild(n);
      }
    },
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    replaceChildren(...nodes) {
      for (const c of [...this.children]) c.parentNode = null;
      this.children = [];
      this.append(...nodes);
    },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    },
    focus() { doc.activeElement = this; },
    addEventListener(type, fn, opts) {
      const signal = opts && typeof opts === 'object' ? opts.signal : null;
      if (signal?.aborted) return;
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      if (signal) signal.addEventListener('abort', () => listeners.get(type)?.delete(fn), { once: true });
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatchEvent(ev) {
      const event = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...ev };
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
      return !event.defaultPrevented;
    },
    click() { if (!this.disabled) this.dispatchEvent({ type: 'click', target: this }); },
    matches(sel) {
      for (const raw of sel.split(',')) {
        const part = raw.trim();
        if (!part) continue;
        if (part.startsWith('.')) {
          if (this.classList.contains(part.slice(1).split(/[:[\s]/)[0])) return true;
        } else {
          const tagPart = part.split(/[:[\s.]/)[0].toUpperCase();
          if (this.tagName === tagPart) {
            if (part.includes(':not([disabled])') && this.disabled) continue;
            return true;
          }
        }
      }
      return false;
    },
    querySelector(sel) {
      for (const child of this.children) {
        if (child.matches(sel)) return child;
        const found = child.querySelector(sel);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(sel)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function createMockDoc() {
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    createElement(tag) { return createMockElement(tag, doc); },
    getElementById(id) { return doc.body.children.find((c) => c.id === id) || null; },
    addEventListener(type, fn, opts) {
      const signal = opts && typeof opts === 'object' ? opts.signal : null;
      if (signal?.aborted) return;
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
      if (signal) signal.addEventListener('abort', () => docListeners.get(type)?.delete(fn), { once: true });
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
    dispatchEvent(ev) {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...ev };
      for (const fn of [...(docListeners.get(event.type) || [])]) fn(event);
      return !event.defaultPrevented;
    },
  };
  doc.documentElement = createMockElement('html', doc);
  doc.documentElement.lang = 'ja';
  doc.body = createMockElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  const overlays = createMockElement('div', doc);
  overlays.id = 'overlays';
  doc.body.appendChild(overlays);
  return doc;
}

test('UI-CLOSE-DURING-MOUNT: the bridge never remounts an already closed dialog', () => {
  const doc = createMockDoc();
  const wb = new V6Workbench();
  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const append = container.appendChild.bind(container);
  const opener = doc.createElement('button');
  doc.body.appendChild(opener);
  opener.focus();
  let mounts = 0;
  container.appendChild = (root) => {
    append(root);
    if (++mounts === 1) {
      const button = root.querySelector('.hex-popover-close');
      button.focus();
      button.click();
    }
    return root;
  };
  const result = wb.openManualRecoveryPopover('segment', { document: doc, container });
  assert.equal(mounts, 1);
  assert.equal(container.children.length, 0);
  assert.equal(result.mounted, false);
  assert.ok(doc.activeElement === opener, 'restore focus when closed during insertion');
  assert.equal(wb.getActivePopoverKind(), null);
});

/* ── R2-T7-01: userOnClose fires exactly once via Escape, outside click, and closeActivePopover ── */
test('R2-T7-01: _mountPopover invokes options.onClose on Escape, outside pointerdown, and closeActivePopover', () => {
  const doc = createMockDoc();
  const wb = new V6Workbench();

  // 1) Escape
  let closedEsc = 0;
  wb.openTypeEditPopover({ kind: 'function', va: '0x1000', name: 'f1' }, {
    document: doc, container: doc.body, onClose: () => { closedEsc++; },
  });
  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(closedEsc, 1);

  // 2) Outside pointerdown
  let closedOutside = 0;
  wb.openManualRecoveryPopover('segment', {
    document: doc, container: doc.body, onClose: () => { closedOutside++; },
  });
  const outsideTarget = doc.createElement('div');
  doc.body.appendChild(outsideTarget);
  doc.dispatchEvent({ type: 'pointerdown', target: outsideTarget });
  assert.equal(closedOutside, 1);

  // 3) Programmatic closeActivePopover
  let closedProg = 0;
  wb.openExportInteropModal({
    document: doc, container: doc.body, onClose: () => { closedProg++; },
  });
  wb.closeActivePopover();
  assert.equal(closedProg, 1);

  // 4) Close button still fires exactly once
  let closedBtn = 0;
  const res = wb.openTypeEditPopover({ kind: 'function', va: '0x1000', name: 'f1' }, {
    document: doc, container: doc.body, onClose: () => { closedBtn++; },
  });
  res.view.element.querySelector('.hex-popover-close').click();
  assert.equal(closedBtn, 1);
});

/* ── R2-T7-02: binary switch and detach reset manualRecoveryController & typeEditController ── */
test('R2-T7-02: onBinaryReady binary switch and detach clear manualRecoveryController and typeEditController state/stacks', () => {
  const notes = { names: new Map(), types: new Map(), structs: [] };
  const wb = new V6Workbench({ notes });

  wb.onBinaryReady({ sha256: 'aaa', name: 'binA' });
  wb.manualRecoveryController.addOrUpdateManualSegment({ startVa: '0x1000', byteLen: 8, kind: 1 });
  wb.openTypeEditPopover({ kind: 'local', va: '0x1000', name: 'v1', currentType: 'int' });
  wb.typeEditController.setDraft('uint64_t');
  wb.typeEditController.commit();
  assert.equal(wb.manualRecoveryController.getState().manualSegments.length, 1);
  assert.equal(wb.typeEditController.getState().canUndo, true);

  // Switch to binary B
  wb.onBinaryReady({ sha256: 'bbb', name: 'binB' });
  assert.equal(wb.manualRecoveryController.getState().manualSegments.length, 0);
  assert.equal(wb.manualRecoveryController.getState().canUndo, false);
  assert.equal(wb.typeEditController.getState().canUndo, false);
  assert.equal(wb.typeEditController.getState().target, null);

  // Detach also clears both controllers
  wb.manualRecoveryController.addOrUpdateManualSegment({ startVa: '0x2000', byteLen: 4, kind: 1 });
  wb.openTypeEditPopover({ kind: 'local', va: '0x2000', name: 'v2', currentType: 'int' });
  wb.typeEditController.setDraft('uint32_t');
  wb.typeEditController.commit();
  wb.detach();
  assert.equal(wb.manualRecoveryController.getState().manualSegments.length, 0);
  assert.equal(wb.typeEditController.getState().canUndo, false);
});

/* ── R2-T7-03: typeEditController undo/redo checks kind+ref+va and preserves unrelated drafts ── */
test('R2-T7-03: undo/redo does not overwrite another VA with same ref or clobber unrelated draftText', () => {
  const ctrl = createTypeEditPopoverController();
  ctrl.openForTarget({ kind: 'param', ref: 'a0', va: '0x1000', currentType: 'int', pinned: false });
  ctrl.setDraft('uint32_t');
  assert.equal(ctrl.commit().ok, true);

  // Open another function's param with same ref `a0` but different VA `0x2000`
  ctrl.openForTarget({ kind: 'param', ref: 'a0', va: '0x2000', currentType: 'void *', pinned: false });
  ctrl.setDraft('char *');
  ctrl.undo();
  let st = ctrl.getState();
  assert.equal(st.target.va, '0x2000');
  assert.equal(st.target.currentType, 'void *', 'must not overwrite different VA currentType');
  assert.equal(st.draftText, 'char *', 'must preserve unrelated in-progress draftText');

  ctrl.redo();
  st = ctrl.getState();
  assert.equal(st.target.currentType, 'void *');
  assert.equal(st.draftText, 'char *');
});

/* ── R2-T7-04: IME composing Escape does not close popovers or fire handleKeyDown ── */
test('R2-T7-04: IME composing keydown events are ignored by popovers and handleKeyDown', () => {
  const doc = createMockDoc();
  const wb = new V6Workbench();

  const res = wb.openTypeEditPopover({ kind: 'function', va: '0x1000', name: 'fn' }, {
    document: doc, container: doc.body,
  });
  doc.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true });
  assert.equal(wb.getActivePopoverKind(), 'type-edit');
  res.view.element.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 229 });
  assert.equal(wb.getActivePopoverKind(), 'type-edit');
  wb.closeActivePopover();

  const ctrl = createTypeEditPopoverController();
  assert.equal(ctrl.handleKeyDown({ key: 'y', isComposing: true }, { kind: 'local', va: '0x1000', name: 'x', currentType: 'int' }), false);
  assert.equal(ctrl.getState().open, false);

  const mrCtrl = createManualRecoveryPopoverController();
  mrCtrl.open('segment');
  const mrView = renderManualRecoveryPopover(mrCtrl, { document: doc, container: doc.body });
  mrView.element.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true });
  assert.equal(mrCtrl.getState().open, true);
  mrView.destroy();

  const exCtrl = createExportInteropController();
  exCtrl.open({ format: 'c-header' });
  const exView = renderExportInteropModal(exCtrl, { document: doc, container: doc.body });
  exView.element.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 229 });
  assert.equal(exCtrl.getState().open, true);
  exView.destroy();
});

/* ── R2-T7-05: interleaved typeEdit & manualRecovery undo does not cross-corrupt typeTx ── */
test('R2-T7-05: typeEdit undo preserves manualSegments and restores pinnedMasks; manualRecovery undo does not push new typeTx', () => {
  const notes = { names: new Map(), types: new Map(), structs: [] };
  const wb = new V6Workbench({ notes });

  wb.openTypeEditPopover({ kind: 'function', va: '0x1000', name: 'f1', currentType: 'int f1(void)', pinned: false });
  wb.typeEditController.setDraft('long f1(void)');
  wb.typeEditController.togglePinned(true);
  wb.typeEditController.commit();
  assert.equal(wb.pinnedMasks['0x1000'], 1);

  wb.manualRecoveryController.addOrUpdateManualSegment({ startVa: '0x2000', byteLen: 8, kind: 1 });
  const depthBeforeTypeUndo = wb.typeTx.undoStack.length;
  assert.equal(wb.exportV2DeltaFields().manualSegments.length, 1);

  // Undo typeEdit: must NOT undo manualSegments, MUST restore pinnedMasks['0x1000']
  wb.typeEditController.undo();
  assert.equal(wb.exportV2DeltaFields().manualSegments.length, 1, 'manual segment must remain intact');
  assert.equal(wb.pinnedMasks['0x1000'], undefined, 'pinnedMask must be restored on typeEdit undo');
  assert.equal(notes.types.get('0x1000'), 'int f1(void)');

  // #9993: the type undo must actually move the edit, not only repaint it.
  assert.equal(wb.typeTx.undoStack.length, depthBeforeTypeUndo - 1);
  assert.equal(wb.typeTx.redoStack.length, 1);
  assert.equal(wb.typeEditController.redo().ok, true);
  assert.equal(wb.exportV2DeltaFields().manualSegments.length, 1);
  assert.equal(wb.typeTx.undoStack.length, depthBeforeTypeUndo);
  assert.equal(wb.typeTx.redoStack.length, 0);

  // Undo manualRecovery: must sync recovery stores without pushing a new typeTx transaction
  const depthBeforeManualUndo = wb.typeTx.undoStack.length;
  wb.manualRecoveryController.undo();
  assert.equal(wb.exportV2DeltaFields().manualSegments.length, 0);
  assert.equal(wb.typeTx.undoStack.length, depthBeforeManualUndo);
});

test('#9993 bridge: type-only history moves one entry past an unrelated edit in both directions', () => {
  const notes = { types: new Map([['0x1000', 'int count(void)']]) };
  const cache = new Map();
  const events = [];
  const wb = new V6Workbench({ notes, _pseudocodeCache: cache }, {
    dispatchEvent: (name, detail) => { if (name === 'hex:type-changed') events.push(detail.action); },
  });
  try {
    const ctrl = wb.typeEditController;
    wb.openTypeEditPopover({ va: 4096n, name: 'count' });
    ctrl.setDraft('long count(void)');
    ctrl.togglePinned(true);
    ctrl.commit();
    const addIndependent = () => {
      wb.typeTx.begin({ label: 'display' });
      wb.displayHints.other = 'decimal';
      wb.typeTx.recordDelta('displayHintsDelta', { key: 'other', after: 'decimal' });
      wb.typeTx.commit();
    };
    addIndependent();
    const bytes = wb.typeTx.totalBytes;
    const first = wb.typeTx.undoStack[0];
    const revision = wb.typeTx.revision;
    const restore = wb.typeTx.restoreSnapshot;
    wb.typeTx.restoreSnapshot = () => { throw new Error('restore failed'); };
    assert.throws(() => ctrl.undo(), /restore failed/);
    wb.typeTx.restoreSnapshot = restore;
    assert.equal(wb.typeTx.undoStack[0], first);
    assert.equal(wb.typeTx.redoStack.length, 0);
    assert.equal(wb.typeTx.totalBytes, bytes);
    assert.equal(wb.typeTx.revision, revision);
    assert.equal(wb._syncingTypeTx, false);
    cache.set('0x1000', 'stale');
    assert.equal(ctrl.undo().ok, true);
    assert.equal(ctrl.getState().draftText, 'int count(void)');
    assert.equal(notes.types.get('0x1000'), 'int count(void)');
    assert.equal(wb.displayHints.other, 'decimal');
    assert.equal(wb.pinnedMasks['0x1000'], undefined);
    assert.equal(cache.has('0x1000'), false);
    assert.equal(wb.typeTx.totalBytes, bytes - first.approxBytes);
    assert.equal(wb.typeTx.revision, revision + 1);
    assert.equal(ctrl.getState().canUndo, false);
    assert.equal(ctrl.undo().ok, false);
    assert.equal(ctrl.getState().canRedo, true);
    assert.equal(ctrl.redo().ok, true);
    assert.equal(ctrl.getState().draftText, 'long count(void)');
    assert.equal(wb.displayHints.other, 'decimal');
    assert.equal(wb.pinnedMasks['0x1000'], 1);
    assert.equal(wb.typeTx.totalBytes, bytes);
    assert.equal(wb.typeTx.revision, revision + 2);
    assert.equal(ctrl.redo().ok, false);
    assert.deepEqual(events, ['commit', 'undo', 'redo']);

    // Move a display edit on top of the type entry in the redo stack.
    assert.equal(ctrl.undo().ok, true);
    assert.equal(wb.undoTypeEdit().ok, true);
    assert.equal(wb.pinnedMasks['0x1000'], undefined, 'undoing the display edit must not resurrect an undone pin');
    assert.equal(wb.displayHints.other, undefined);
    cache.set('0x1000', 'stale');
    assert.equal(ctrl.redo().ok, true);
    assert.equal(cache.has('0x1000'), false);
    assert.equal(wb.displayHints.other, undefined);
    assert.equal(ctrl.getState().canRedo, false);
    assert.deepEqual(wb.typeTx.redoStack.map(tx => tx.label), ['display']);
    assert.deepEqual(wb.typeTx.undoStack.map(tx => tx.label), ['type-edit']);
    assert.equal(notes.types.get('0x1000'), 'long count(void)');
    assert.equal(ctrl.getState().draftText, 'long count(void)');
    assert.equal(wb.pinnedMasks['0x1000'], 1);
    assert.equal(wb.redoTypeEdit().ok, true);
    assert.equal(wb.displayHints.other, 'decimal');
    assert.equal(ctrl.undo().ok, true);
    assert.equal(wb.redoTypeEdit().ok, true);
    assert.equal(wb.displayHints.other, 'decimal', 'global redo of a selectively undone edit must keep the later display choice');
  } finally {
    wb.dispose();
  }
});

test('#9993 bridge: no type undo or redo is offered for unrelated history or during a transaction', () => {
  const wb = new V6Workbench({ notes: { types: new Map() } });
  try {
    const ctrl = wb.typeEditController;
    wb.typeTx.begin({ label: 'display' });
    wb.typeTx.commit();
    assert.equal(ctrl.getState().canUndo, false);
    assert.equal(wb.undoTypeEdit().ok, true);
    assert.equal(ctrl.getState().canRedo, false);
    wb.openTypeEditPopover({ va: 4096, name: 'count' });
    ctrl.setDraft('short count(void)');
    ctrl.commit();
    wb.typeTx.begin({ label: 'display' });
    assert.equal(ctrl.getState().canUndo, false);
    assert.equal(ctrl.undo().ok, false);
    assert.equal(ctrl.getState().draftText, 'short count(void)');
    wb.typeTx.rollback();
    assert.equal(ctrl.getState().canUndo, true);
  } finally {
    wb.dispose();
  }
});

test('#9993 bridge: close during teardown restores the opener once, not twice', () => {
  for (const acceptFocus of [true, false]) {
    const wb = new V6Workbench();
    const doc = createMockDoc();
    const opener = doc.createElement('button');
    doc.body.appendChild(opener);
    opener.focus();
    let restores = 0;
    opener.focus = () => { restores++; if (acceptFocus) doc.activeElement = opener; };
    let closes = 0;
    wb._mountPopover('type-edit', (_ctrl, opts) => {
      const element = doc.createElement('div');
      const field = doc.createElement('input');
      element.appendChild(field);
      opts.container.appendChild(element);
      field.focus();
      return { element, destroy() { element.remove(); doc.activeElement = doc.body; opts.onClose(); } };
    }, {}, { document: doc, onClose: () => { closes++; } });
    wb.closeActivePopover();
    assert.equal(restores, 1);
    assert.equal(closes, 1);
    assert.equal(doc.activeElement, acceptFocus ? opener : doc.body);
    wb.dispose();
  }
});

test('#9993 bridge: switching documents or detaching clears drawer data and filters; same document retains them', () => {
  const wb = new V6Workbench();
  const ctrl = wb.slicePanelController;
  const initial = ctrl.getState();
  const open = () => {
    wb.openSlicePanel({ va: 4096n, direction: 'forward', steps: [
      { expr: 'old item', va: 4096n, depth: 2 },
      { expr: 'other item', va: 4097n, depth: 1 },
      { expr: 'old deeper', va: 4098n, depth: 3 },
    ] });
    ctrl.setFilter({ search: 'old', maxDepth: 2 });
  };
  try {
    wb.onBinaryReady({ name: 'A' });
    open();
    wb.onBinaryReady({ name: 'A' });
    const same = ctrl.getState();
    assert.deepEqual(same.filter, { onlyDeobfuscated: false, search: 'old', maxDepth: 2 });
    assert.equal(same.steps.length, 3);
    assert.deepEqual(same.visibleSteps.map(step => step.expr), ['old item']);
    wb.onBinaryReady({ name: 'B' });
    assert.deepEqual(ctrl.getState(), initial);
    open();
    wb.detach();
    assert.deepEqual(ctrl.getState(), initial);
    wb.onBinaryReady({ name: 'C' });
    wb.openSlicePanel({ va: 8192n, steps: [{ expr: 'new item', va: 8192n }] });
    assert.equal(ctrl.getState().visibleSteps[0].expr, 'new item');
  } finally {
    wb.dispose();
  }
});

/* ── R2-T7-06: jev-advisory updates status text on user cancel ── */
test('R2-T7-06: jev-advisory cancel updates status text instead of leaving Comparing...', async () => {
  const doc = createMockDoc();
  globalThis.document = doc;
  globalThis.window = { innerWidth: 1024, innerHeight: 768, addEventListener() {}, removeEventListener() {} };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };

  const { appendJevAlternativeAction } = await import('../js/ui/jev-advisory.js');
  const host = doc.createElement('div');
  doc.body.appendChild(host);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      reject(err);
    }, { once: true });
  });

  try {
    const app = { backend: { gen: 1 }, symbols: { nameAt: () => null } };
    appendJevAlternativeAction(
      app,
      { text: 'hp' },
      { verdict: 'ambiguous' },
      host,
      null,
      { rankedCandidates: [{ addr: 0x1000n, score: 10 }, { addr: 0x2000n, score: 8 }] },
    );
    const openRow = host.querySelector('li');
    assert.ok(openRow);
    openRow.click();

    const overlays = doc.getElementById('overlays');
    const keyInput = overlays.querySelector('input');
    const buttons = overlays.querySelectorAll('button');
    const submitBtn = buttons.find((b) => /候補を比較する|Compare candidates/.test(b.textContent));
    const cancelBtn = buttons.find((b) => /キャンセル|Cancel/.test(b.textContent));
    assert.ok(keyInput && submitBtn && cancelBtn);

    keyInput.value = 'test-key';
    submitBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    cancelBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const collectText = (node) => [node.textContent || '', ...(node.children || []).map(collectText)].join('\n');
    const allText = collectText(overlays);
    assert.match(allText, /キャンセルしました|Comparison cancelled/);
    assert.doesNotMatch(allText, /候補を比較しています…|Comparing candidates…/);
  } finally {
    globalThis.fetch = origFetch;
  }
});

/* ── R2-T7-07: binexport2-writer parseInt32 rejects non-numeric types ── */
test('R2-T7-07: encodeBinExport2 rejects empty string, boolean, and null for int32 fields', () => {
  const baseVertices = [{ address: 0x1000n }];
  assert.throws(
    () => encodeBinExport2({ callGraph: { vertex: baseVertices, edge: [{ sourceVertexIndex: '', targetVertexIndex: 0 }] } }),
    TypeError,
  );
  assert.throws(
    () => encodeBinExport2({ callGraph: { vertex: baseVertices, edge: [{ sourceVertexIndex: false, targetVertexIndex: 0 }] } }),
    TypeError,
  );
  assert.throws(
    () => encodeBinExport2({ callGraph: { vertex: baseVertices, edge: [{ sourceVertexIndex: 0, targetVertexIndex: null }] } }),
    TypeError,
  );
  // Valid integer & numeric string still succeed
  const okBytes = encodeBinExport2({ callGraph: { vertex: baseVertices, edge: [{ sourceVertexIndex: 0, targetVertexIndex: '0' }] } });
  assert.ok(okBytes instanceof Uint8Array && okBytes.byteLength > 0);
});
