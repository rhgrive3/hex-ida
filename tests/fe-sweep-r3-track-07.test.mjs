import test from 'node:test';
import assert from 'node:assert/strict';

import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';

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
      contains(c) { return _className.split(/\s+/).includes(c); },
      toggle(c, force) {
        const has = _className.split(/\s+/).includes(c);
        const want = force === undefined ? !has : Boolean(force);
        if (want) this.add(c);
        else this.remove(c);
        return want;
      },
    },
    get value() { return _value; },
    set value(v) { _value = String(v ?? ''); },
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      for (const n of nodes) if (n && typeof n === 'object') this.appendChild(n);
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) {
        this.children.splice(i, 1);
        child.parentNode = null;
      }
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    replaceChildren(...nodes) {
      for (const c of this.children.slice()) this.removeChild(c);
      this.append(...nodes);
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    focus() { doc.activeElement = this; },
    addEventListener(type, fn, opts) {
      const sig = typeof opts === 'object' ? opts?.signal : null;
      if (sig?.aborted) return;
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      if (sig) sig.addEventListener('abort', () => listeners.get(type)?.delete(fn), { once: true });
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  return el;
}

function createMockDoc() {
  const docListeners = new Map();
  const doc = {
    activeElement: null,
    createElement(tag) { return createMockElement(tag, doc); },
    addEventListener(type, fn, opts) {
      const sig = typeof opts === 'object' ? opts?.signal : null;
      if (sig?.aborted) return;
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
      if (sig) sig.addEventListener('abort', () => docListeners.get(type)?.delete(fn), { once: true });
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    _listenerCount(type) {
      return docListeners.get(type)?.size ?? 0;
    },
  };
  doc.body = createMockElement('body', doc);
  return doc;
}

/* ── R3-T7-01: re-opening the same popover/drawer/modal keeps it open ── */
test('R3-T7-01: re-opening the same popover/drawer/modal does not close its own newly-opened state', () => {
  const doc = createMockDoc();
  const app = { notes: { names: new Map(), types: new Map(), structs: [] } };
  const wb = new V6Workbench(app);

  // 1. Type Edit Popover re-opened on a second target while already open
  const firstType = wb.openTypeEditPopover({ kind: 'function', va: '0x1000', name: 'fn_a' }, { document: doc, container: doc.body });
  assert.equal(wb.typeEditController.getState().open, true);
  assert.equal(firstType.view.element.getAttribute('data-open'), 'true');

  const secondType = wb.openTypeEditPopover({ kind: 'function', va: '0x2000', name: 'fn_b' }, { document: doc, container: doc.body });
  assert.equal(wb.typeEditController.getState().open, true);
  assert.equal(wb.typeEditController.getState().target?.va, '0x2000');
  assert.equal(secondType.view.element.getAttribute('data-open'), 'true');
  assert.equal(doc._listenerCount('keydown'), 1);

  // 2. Manual Recovery Popover re-opened on another tab while already open
  const firstRec = wb.openManualRecoveryPopover({ tab: 'segment' }, { document: doc, container: doc.body });
  assert.equal(wb.manualRecoveryController.getState().open, true);
  assert.equal(firstRec.view.element.getAttribute('data-open'), 'true');

  const secondRec = wb.openManualRecoveryPopover({ tab: 'abi' }, { document: doc, container: doc.body });
  assert.equal(wb.manualRecoveryController.getState().open, true);
  assert.equal(wb.manualRecoveryController.getState().activeTab, 'abi');
  assert.equal(secondRec.view.element.getAttribute('data-open'), 'true');

  // 3. Slice Panel re-opened on another target while already open
  const firstSlice = wb.openSlicePanel({ va: '0x1000', funcName: 'fn_a' }, { document: doc, container: doc.body });
  assert.equal(wb.slicePanelController.getState().open, true);
  assert.equal(firstSlice.view.element.getAttribute('data-open'), 'true');

  const secondSlice = wb.openSlicePanel({ va: '0x3000', funcName: 'fn_c' }, { document: doc, container: doc.body });
  assert.equal(wb.slicePanelController.getState().open, true);
  assert.equal(wb.slicePanelController.getState().rootTarget?.va, '0x3000');
  assert.equal(secondSlice.view.element.getAttribute('data-open'), 'true');

  // 4. Export Interop Modal re-opened with another format while already open
  const firstExport = wb.openExportInteropModal({ format: 'c-header', document: doc, container: doc.body });
  assert.equal(wb.exportInteropController.getState().open, true);
  assert.equal(firstExport.view.element.getAttribute('data-open'), 'true');

  const secondExport = wb.openExportInteropModal({ format: 'interop-json', document: doc, container: doc.body });
  assert.equal(wb.exportInteropController.getState().open, true);
  assert.equal(wb.exportInteropController.getState().format, 'interop-json');
  assert.equal(secondExport.view.element.getAttribute('data-open'), 'true');

  wb.closeActivePopover();
  assert.equal(doc._listenerCount('keydown'), 0);
  assert.equal(doc._listenerCount('pointerdown'), 0);
});

/* ── R3-T7-02: undoTypeEdit / redoTypeEdit restores app.notes.types & syncs typeEditController ── */
test('R3-T7-02: undoTypeEdit and redoTypeEdit restore app.notes.types and stay in sync with typeEditController', () => {
  const notes = { names: new Map(), types: new Map(), structs: [] };
  const wb = new V6Workbench({ notes });

  wb.openTypeEditPopover({
    kind: 'function',
    va: '0x1000',
    name: 'hero_damage',
    currentType: 'int64_t hero_damage(int64_t a1)',
    pinned: false,
  });
  wb.typeEditController.setDraft('uint64_t hero_damage(uint64_t a1)');
  wb.typeEditController.togglePinned(true);
  const commitRes = wb.typeEditController.commit();
  assert.equal(commitRes.ok, true);
  assert.equal(notes.types.get('0x1000'), 'uint64_t hero_damage(uint64_t a1)');
  assert.equal(wb.pinnedMasks['0x1000'], 1);
  assert.equal(wb.typeEditController.getState().canUndo, true);

  // Global Ctrl+Z -> wb.undoTypeEdit()
  const undoRes = wb.undoTypeEdit();
  assert.equal(undoRes.ok, true);
  assert.equal(notes.types.get('0x1000'), 'int64_t hero_damage(int64_t a1)', 'notes.types must revert on undoTypeEdit');
  assert.equal(wb.pinnedMasks['0x1000'], undefined);
  assert.equal(wb.typeEditController.getState().canUndo, false, 'typeEditController undo stack must stay in sync');
  assert.equal(wb.typeEditController.getState().canRedo, true, 'typeEditController redo stack must stay in sync');

  // Global Ctrl+Y -> wb.redoTypeEdit()
  const redoRes = wb.redoTypeEdit();
  assert.equal(redoRes.ok, true);
  assert.equal(notes.types.get('0x1000'), 'uint64_t hero_damage(uint64_t a1)', 'notes.types must re-apply on redoTypeEdit');
  assert.equal(wb.pinnedMasks['0x1000'], 1);
  assert.equal(wb.typeEditController.getState().canUndo, true);
  assert.equal(wb.typeEditController.getState().canRedo, false);
});

/* ── R3-T7-03: _runAutoAnalysis respects providers.isCurrent() across async callbacks ── */
test('R3-T7-03: _runAutoAnalysis ignores stale manifest errors when providers.isCurrent() turns false', async () => {
  let current = true;
  const wb = new V6Workbench(
    { notes: { names: new Map(), types: new Map(), structs: [] } },
    {
      autoAnalysis: {
        enableHexSig: true,
        hexsigManifestUrl: 'https://example.invalid/manifest.json',
        hexsigFetchManifest: async () => {
          current = false;
          throw new Error('offline_after_switch');
        },
        yieldFn: () => Promise.resolve(),
      },
    },
  );
  let updatesAfterStale = 0;
  wb.subscribeAutoAnalysis(() => {
    if (!current) updatesAfterStale += 1;
  });

  await wb._runAutoAnalysisPipeline(
    wb._autoGen,
    {
      isCurrent: () => current,
      binaryMeta: { sha256: 'bin-stale-test', format: 'elf', architecture: 'arm64' },
      getFunctions: () => [{ addr: 0x1000n, name: 'sub_1000' }],
      readFunctionBytes: () => new Uint8Array([0x00, 0x00, 0x80, 0xd2, 0xc0, 0x03, 0x5f, 0xd6]),
      getDeobfCandidates: () => [],
    },
  );

  assert.equal(updatesAfterStale, 0, 'stale manifest catch must not emit auto-analysis updates');
  assert.notEqual(wb.getAutoAnalysisState().hexsig.status, 'offline', 'stale manifest catch must not overwrite hexsig status');
});

test('R3-T7-03: _runAutoAnalysis Phase 3 onResult skips deobfOverlay mutations when providers.isCurrent() turns false', async () => {
  let current = true;
  const wb = new V6Workbench(
    { notes: { names: new Map(), types: new Map(), structs: [] } },
    {
      autoAnalysis: {
        enableHexSig: false,
        yieldFn: () => Promise.resolve(),
      },
    },
  );

  await wb._runAutoAnalysisPipeline(
    wb._autoGen,
    {
      isCurrent: () => current,
      binaryMeta: { sha256: 'bin-phase3-stale', format: 'elf', architecture: 'arm64' },
      getDeobfCandidates: () => [{
        va: '0x4000',
        ir: {
          blocks: [],
          exprs: [{ id: 'e1', expr: '(x ^ y) + 2 * (x & y)' }],
        },
      }],
      loadDeobfCandidateInput: (cand) => {
        current = false;
        return {
          va: cand.va,
          ssa: null,
          mbaExprs: [{ id: 'e1', va: '0x4000', expr: '(x ^ y) + 2 * (x & y)' }],
        };
      },
    },
  );

  assert.equal(wb._deobfSummaries.size, 0, 'stale Phase 3 onResult must not record deobf results');
  assert.equal(wb.deobfOverlay.revision, 0, 'stale Phase 3 onResult must not mutate deobfOverlay');
});
