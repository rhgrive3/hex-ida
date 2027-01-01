import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { App } from '../js/app.js';
import { NoteStore } from '../js/names.js';
import { decodeSessionSnapshot } from '../js/cache/hexdb/session-persistence.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { PRIMARY_NAV } from '../js/ui/registry.js';
import {
  DELTA_SESSION_FORMAT,
  DELTA_SESSION_VERSION,
  MAX_DELTA_ENTRY_BYTES,
  DeltaSessionStore,
  countDeltaItems,
  serializeDeltaJson,
  parseDeltaJson,
} from '../js/cache/delta-session.js';
import {
  validateCTypeSyntax,
  buildNotesTypeSlots,
  createTypeEditPopoverController,
  renderTypeEditPopover,
} from '../js/ui/type-edit-popover.js';
import {
  createSlicePanelController,
  renderSlicePanel,
} from '../js/ui/slice-panel.js';
import {
  INTEROP_SCHEMA_ID,
  DWARF_SUMMARY_SCHEMA_ID,
  HEXDB_DELTA_FORMAT,
  HEXDB_DELTA_VERSION,
  exportCHeader,
  exportBinExport2,
  importBinExport2,
  MAX_INTEROP_JSON_BYTES,
  exportInteropJson,
  importInteropJson,
  exportDwarfSummaryJson,
  validateDwarfSummaryJson,
  exportHexDbDeltaBundle,
  importHexDbDeltaBundle,
  exportFridaSnippet,
  createExportInteropController,
  renderExportInteropModal,
} from '../js/ui/export-interop.js';
import {
  MANUAL_SEG_KINDS,
  validateManualSegment,
  validateFuncChunk,
  validateCustomAbi,
  validateStackSlotOverride,
  validateShiftedPtr,
  createManualRecoveryPopoverController,
  renderManualRecoveryPopover,
} from '../js/ui/manual-recovery-popover.js';
import {
  GATE_E_SCHEMA_ID,
  GATE_E_AXES,
  UNSAFE_HTML_SINK_RE,
  collectLocalMetrics,
  evaluateGateEScorecard,
  formatGateEJson,
  formatGateETable,
} from '../tools/validation/public-benchmark/gate-e-scorecard.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Lightweight Node mock DOM that:
 * - Strictly enforces XSS safety (throws on innerHTML / outerHTML assignment)
 * - Supports AbortSignal on addEventListener for leak verification
 * - Supports parentNode, remove(), closest() for event delegation & teardown
 */
function createStrictMockDocument() {
  function createElement(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      type: '',
      parentNode: null,
      children,
      get firstChild() {
        return children.length > 0 ? children[0] : null;
      },
      appendChild(child) {
        child.parentNode = this;
        children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) {
          children.splice(idx, 1);
          child.parentNode = null;
        }
        return child;
      },
      remove() {
        if (this.parentNode) this.parentNode.removeChild(this);
      },
      setAttribute(k, v) {
        attrs.set(String(k), String(v));
      },
      getAttribute(k) {
        return attrs.has(String(k)) ? attrs.get(String(k)) : null;
      },
      closest(selector) {
        const attrMatch = selector.match(/^\[([A-Za-z0-9_-]+)\]$/);
        let cur = this;
        while (cur) {
          if (attrMatch && cur.getAttribute(attrMatch[1]) != null) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      addEventListener(ev, fn, opts) {
        const signal = opts && typeof opts === 'object' ? opts.signal : null;
        if (signal?.aborted) return;
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
        if (signal) {
          signal.addEventListener('abort', () => {
            listeners.get(ev)?.delete(fn);
          }, { once: true });
        }
      },
      dispatchEvent(evName, payload = {}) {
        const event = { target: this, ...payload };
        let cur = this;
        while (cur) {
          for (const fn of [...(cur._getListeners(evName) ?? [])]) fn(event);
          cur = cur.parentNode;
        }
      },
      _getListeners(evName) {
        return listeners.get(evName);
      },
      click() {
        this.dispatchEvent('click', { target: this });
      },
      findAll(predicate, out = []) {
        if (predicate(this)) out.push(this);
        for (const c of children) c.findAll(predicate, out);
        return out;
      },
      collectText() {
        return [this.textContent, ...children.map((c) => c.collectText())].filter(Boolean).join('\n');
      },
    };
    Object.defineProperty(node, 'innerHTML', {
      set() { throw new Error('XSS VIOLATION: innerHTML assignment is strictly forbidden'); },
      get() { return ''; },
    });
    Object.defineProperty(node, 'outerHTML', {
      set() { throw new Error('XSS VIOLATION: outerHTML assignment is strictly forbidden'); },
      get() { return ''; },
    });
    return node;
  }
  return { createElement };
}

function buildFullPassingGateEMetrics() {
  return {
    'type-sig-propagation': {
      humanEvalExecPassRate: 1.0,
      compilerTruthMismatches: 0,
      dirtyConeSyncMs: 9.4,
      pathA2ReDecompileMs: 11.2,
      r2iPathB: 1.21,
      r2iPathA1: 1.32,
    },
    'til-sdk-resolution': {
      tilHubTop1Accuracy: 0.97,
      il2cppPartialParseRecovery: 0.995,
      headerParsePeakMb: 3.1,
      sdkBatchRecovery: 0.99,
      zipBombTraversalRejectRate: 1.0,
    },
    'struct-bitfield-union': {
      idaMacroF1: 0.86,
      idaBitfieldF1: 0.74,
      idaStructF1: 0.85,
      macroF1: 0.89,
      bitfieldF1: 0.84,
      structF1: 0.88,
      falseCertaintyRate: 0.008,
    },
    'manual-recovery': {
      deltaV2RoundTripRate: 1.0,
      undoRedoRestoreRate: 1.0,
      containerOfC11CompileFailures: 0,
    },
    'region-stackweb-asm-island': {
      hugeFuncSilentFallbacks: 0,
      stackWebSplitF1: 0.93,
      nonEscapeMisSplits: 0,
      asmIslandSsaCorruptions: 0,
    },
    'hexsig-delta-porting': {
      idaFlirtSameOptF1: 0.92,
      idaFlirtCrossOptF1: 0.52,
      sameOptF1: 0.94,
      crossOptF1: 0.76,
      crossOptFpr: 0.002,
      deltaPortAccuracy: 0.97,
    },
    'cross-func-slicing-cxx-stl': {
      sliceBudgetViolations: 0,
      stackXorStringRecall: 0.94,
      stackXorStringFpr: 0.0,
      copyFindBarZeroDiffRate: 1.0,
      stlMultiInheritF1: 0.85,
    },
    'deobfuscation-cff-mba-emu': {
      cffRecoveryRate: 0.93,
      naturalFsmFalsePositiveRate: 0.0,
      mbaSimplificationRate: 0.95,
      mbaEquivProofErrors: 0,
      miniEmuDecodeRecall: 0.89,
      miniEmuOutOfBoundsWrites: 0,
    },
    'hexdb-memory-budgets': {
      hexdbXrefMissingRate: 0.0,
      hexdbQueryMedianMs: 28.5,
      mobilePeakHeapMb: 198,
      desktopPeakHeapMb: 640,
      ioTransferRatio: 0.08,
      wasmSizeRawMib: 0.82,
      wasmSizeGzipKib: 320,
    },
    'export-ui-interop-rollback-parity': {
      primaryNavLength: 4,
      missingUiFiles: 0,
      uiXssSinkCount: 0,
      exportInteropRoundTripRate: 1.0,
      wasmJsParityRate: 1.0,
      wasmExternalImports: 0,
    },
  };
}

/* ── 1. Architecture & Security Invariants ───────────────────── */

test('Invariant: PRIMARY_NAV.length === 4 untouched & zero unsafe HTML sinks in Track 10 UI', () => {
  assert.equal(PRIMARY_NAV.length, 4);
  const uiFiles = [
    'js/ui/controller-view.js',
    'js/ui/type-edit-popover.js',
    'js/ui/slice-panel.js',
    'js/ui/export-interop.js',
    'js/ui/manual-recovery-popover.js',
  ];
  for (const rel of uiFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    UNSAFE_HTML_SINK_RE.lastIndex = 0;
    assert.equal(UNSAFE_HTML_SINK_RE.test(src), false, `Unsafe HTML sink detected in ${rel}`);
  }
});

for (const [create, render, open] of [
  [createTypeEditPopoverController, renderTypeEditPopover, (c) => c.openForTarget({ currentType: 'int' })],
  [createManualRecoveryPopoverController, renderManualRecoveryPopover, (c) => c.open()],
  [createExportInteropController, renderExportInteropModal, (c) => c.open()],
  [createSlicePanelController, renderSlicePanel, (c) => c.openSlice()],
]) {
  test(`UI-CLOSE-DURING-MOUNT: ${render.name} tears down before notifying the host`, () => {
    const document = createStrictMockDocument();
    const controller = create();
    open(controller);
    const container = document.createElement('div');
    const append = container.appendChild.bind(container);
    let closed = 0;
    container.appendChild = (root) => {
      append(root);
      assert.equal(root.getAttribute('data-open'), 'true');
      root.findAll((n) => n.className.endsWith('-close'))[0].click();
      return root;
    };
    const view = render(controller, {
      document, container,
      onClose() {
        closed++;
        assert.equal(container.children.length, 0);
      },
    });
    assert.equal(closed, 1);
    assert.equal(controller.getState().open, false);
    open(controller);
    assert.equal(view.element.getAttribute('data-open'), 'false', 'closed view must be unsubscribed');
    view.element.findAll((n) => n.className.endsWith('-close'))[0].click();
    assert.equal(controller.getState().open, true, 'closed view must not retain click listeners');
    view.destroy();
    assert.equal(closed, 1);
  });
}

/* ── 2. Type-Edit Popover (js/ui/type-edit-popover.js) ───────── */

test('Type-Edit Popover: C-type syntax validation, debounce, undo/redo, XSS safety & destroy() cleanup', async () => {
  assert.equal(validateCTypeSyntax('int64_t process(void *ctx, uint32_t count)', 'function').valid, true);
  assert.equal(
    validateCTypeSyntax('int64_t __usercall f@<x0>(void *ctx@<x20>, uint64_t key@<0x10[sp]>)', 'function').valid,
    true,
  );
  assert.equal(validateCTypeSyntax('uint32_t flags : 4', 'field').valid, true);
  assert.equal(validateCTypeSyntax('Player *__shifted(Player, 0x18)', 'local').valid, true);
  assert.equal(validateCTypeSyntax('<img onerror=alert(1)>', 'local').valid, false);
  assert.equal(validateCTypeSyntax('int __usercall bad@<x0>(int a@<sp>)', 'function').valid, false);

  const fnRes = validateCTypeSyntax('int64_t my_fn(void *ctx, uint32_t n)', 'function');
  const slots = buildNotesTypeSlots('0x100004000', fnRes);
  assert.equal(slots['fn:0x100004000:ret'], 'int64_t');
  assert.equal(slots['fn:0x100004000:arg0'], 'void *ctx');

  let abortedReason = null;
  const commits = [];
  const ctrl = createTypeEditPopoverController({ onCommit: (tx) => commits.push(tx) });
  const doc = createStrictMockDocument();
  const view = renderTypeEditPopover(ctrl, { document: doc, debounceMs: 25 });

  const maliciousName = '<img src=x onerror=alert(1)>';
  assert.equal(
    ctrl.handleKeyDown(
      { key: 'Y', ctrlKey: false, metaKey: false, altKey: false },
      { kind: 'local', ref: 'loc_1', name: maliciousName, va: '0x100004120', currentType: 'uint64_t', pinned: false },
    ),
    true,
  );
  assert.equal(view.element.findAll((n) => n.tagName === 'IMG').length, 0);
  assert.ok(view.element.collectText().includes(maliciousName));

  // Debounced input test
  const inputEl = view.element.findAll((n) => n.getAttribute('data-field') === 'type-input')[0];
  inputEl.value = 'const char *';
  inputEl.dispatchEvent('input', { target: inputEl });
  assert.equal(ctrl.getState().draftText, 'uint64_t', 'Draft should be debounced initially');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ctrl.getState().draftText, 'const char *', 'Draft should update after debounce');

  ctrl.togglePinned(true);
  assert.equal(ctrl.commit().ok, true);
  assert.equal(commits.length, 1);

  ctrl.setActiveAbortController({ abort: (r) => { abortedReason = r; } });
  assert.equal(ctrl.undo().ok, true);
  assert.equal(abortedReason, 'undo-redo');
  assert.equal(ctrl.redo().ok, true);

  // Destroy should abort all listeners & cancel pending debounce timer
  inputEl.value = 'int32_t';
  inputEl.dispatchEvent('input', { target: inputEl });
  view.destroy();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ctrl.getState().draftText, 'const char *', 'Debounced timer must be cleared on destroy()');

  const closeBtn = view.element.findAll((n) => n.className === 'hex-popover-close')[0];
  closeBtn.click();
  assert.equal(ctrl.getState().open, true, 'Listeners must not fire after destroy()');
});

for (const operation of ['commit', 'undo', 'redo']) {
  test(`Type-Edit Popover: #9993 failed ${operation} leaves draft and history retryable`, () => {
    let fail = false;
    const callback = () => { if (fail) throw new Error('save failed'); };
    const ctrl = createTypeEditPopoverController({
      onCommit: callback, onUndo: callback, onRedo: callback,
    });
    ctrl.openForTarget({ kind: 'local', va: '0x1000', name: 'count', currentType: 'int', persistedType: null });
    ctrl.setDraft('long');
    ctrl.togglePinned(true);
    assert.equal(ctrl.commit().ok, true);
    if (operation !== 'undo') assert.equal(ctrl.undo().ok, true);
    if (operation === 'commit') ctrl.setDraft('double');
    const before = ctrl.getState();
    const events = [];
    ctrl.subscribe(s => events.push(s));
    fail = true;
    assert.throws(() => ctrl[operation](), /save failed/);
    assert.deepEqual(ctrl.getState(), before);
    assert.equal(events.length, 0);
    fail = false;
    assert.equal(ctrl[operation]().ok, true);
    assert.equal(events.length, 1);
    const after = ctrl.getState();
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.draftText, { commit: 'double', undo: 'int', redo: 'long' }[operation]);
    assert.equal(after.target.persistedType, operation === 'undo' ? null : after.draftText);
    assert.equal(after.pinned, operation === 'redo');
    assert.equal(after.canRedo, operation === 'undo');
  });
}

// #9993: production undo/redo go through App and V6Workbench, not the
// controller's private stacks. Fail snapshot capture *after* the note changes.
for (const operation of ['commit', 'undo', 'redo']) {
  test(`Type-Edit Popover: #9993 workbench retries failed ${operation} without losing saved state`, (t) => {
    const app = Object.assign(Object.create(App.prototype), {
      notes: new NoteStore(), _undoStack: [], _redoStack: [], _pseudocodeCache: new Map(),
    });
    const events = [];
    const wb = app.v6 = new V6Workbench(app, { dispatchEvent: (name, detail) => events.push([name, detail.action]) });
    t.after(() => wb.dispose());
    const key = '4096:count';
    app.notes.types.set(key, 'int');
    wb.openTypeEditPopover({ kind: 'local', va: 4096n, varKey: 'count', name: 'count' });
    const ctrl = wb.typeEditController;
    ctrl.setDraft('long');
    ctrl.togglePinned(true);
    assert.equal(ctrl.commit().ok, true);
    if (operation !== 'undo') assert.equal(ctrl.undo().ok, true);
    if (operation === 'commit') {
      ctrl.setDraft('double');
      ctrl.togglePinned(true);
    }
    const tx = wb.typeTx;
    wb.sessionPersistence.attachBinary('type-edit-test');
    app._pseudocodeCache.set('0x1000', 'cached');
    events.length = 0;
    const snapshot = () => structuredClone({
      editor: ctrl.getState(), notes: app.notes.types, noteRevision: app.notes._revCounter,
      pins: wb.pinnedMasks, cache: app._pseudocodeCache, sequence: app._editHistorySeq,
      undo: tx.undoStack, redo: tx.redoStack, bytes: tx.totalBytes, revision: tx.revision,
    });
    const before = snapshot();
    if (operation === 'commit') {
      const capture = tx.captureSnapshot;
      tx.captureSnapshot = () => {
        if (tx.activeTx) throw new Error('snapshot failed');
        return capture();
      };
      assert.equal(ctrl.commit().ok, false);
      tx.captureSnapshot = capture;
    } else {
      const restore = tx.restoreSnapshot;
      tx.restoreSnapshot = () => { throw new Error('restore failed'); };
      assert.throws(() => ctrl[operation](), /restore failed/);
      tx.restoreSnapshot = restore;
      assert.equal(app._applyingTypeTx, false);
    }
    assert.equal(tx.activeTx, null);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(events, []);
    assert.equal(wb.sessionPersistence.hasPendingSave(), false);

    assert.equal(ctrl[operation]().ok, true);
    assert.equal(tx.revision, before.revision + 1);
    assert.equal(ctrl.getState().revision, before.editor.revision + 1);
    assert.deepEqual([tx.undoStack.length, tx.redoStack.length], operation === 'undo' ? [0, 1] : [1, 0]);
    assert.deepEqual(events, [['hex:type-changed', operation]]);
    assert.equal(app._pseudocodeCache.has('0x1000'), false);
    const saved = decodeSessionSnapshot(wb.sessionPersistence.takePendingSavePayload().bytes);
    const expected = { commit: 'double', undo: 'int', redo: 'long' }[operation];
    assert.equal(saved.notes.types[key], expected);
    assert.equal(Boolean(saved.v2Delta.pinnedMasks[key]), operation !== 'undo');
    assert.equal(ctrl.getState().target.persistedType, expected);
  });
}

test('Type-Edit Popover: #9993 workbench failed Apply keeps draft open and does not create an unsaved note', (t) => {
  const notes = new NoteStore();
  const wb = new V6Workbench({ notes });
  t.after(() => wb.dispose());
  const ctrl = wb.typeEditController;
  ctrl.openForTarget({ kind: 'local', va: '0x1000', currentType: 'int' });
  const view = renderTypeEditPopover(ctrl, { document: createStrictMockDocument(), debounceMs: 100 });
  t.after(() => view.destroy());
  const input = view.element.findAll(n => n.getAttribute('data-field') === 'type-input')[0];
  input.value = 'long';
  input.dispatchEvent('input');
  const commit = wb.typeTx.commit;
  wb.typeTx.commit = () => { throw new Error('save failed'); };
  view.element.findAll(n => n.className === 'hex-btn-apply')[0].click();
  assert.equal(ctrl.getState().open, true);
  assert.equal(ctrl.getState().draftText, 'long');
  assert.equal(notes.types.has('0x1000'), false);
  assert.match(view.element.findAll(n => n.getAttribute('data-role') === 'validation-status')[0].textContent,
    /保存できません|Could not save/);
  wb.typeTx.commit = commit;
  input.dispatchEvent('keydown', { key: 'Enter' });
  assert.equal(ctrl.getState().open, false);
  assert.equal(notes.types.get('0x1000'), 'long');
  assert.equal(wb.typeTx.undoStack.length, 1);
});

test('Type-Edit Popover: #9993 one address across saved slots, reopen, undo, redo and external sync', () => {
  const ctrl = createTypeEditPopoverController();
  const target = { kind: 'local', name: 'count', notesKey: '4096:count', va: 4096n, currentType: 'int' };
  ctrl.openForTarget(target);
  ctrl.setDraft('unsigned long');
  const tx = ctrl.commit().transaction;
  assert.equal(tx.target.va, '0x1000');
  assert.equal(tx.notesDelta['type:0x1000'], 'unsigned long');
  ctrl.close();
  ctrl.openForTarget({ ...target, va: '0X001000', currentType: tx.afterType });
  assert.equal(ctrl.undo().ok, true);
  assert.equal(ctrl.getState().draftText, 'int');
  assert.equal(ctrl.redo().ok, true);
  assert.equal(ctrl.getState().draftText, 'unsigned long');
  ctrl.syncFromExternal({ va: '4096', currentType: 'short', persistedType: 'short' });
  assert.equal(ctrl.getState().draftText, 'short');
  ctrl.syncFromExternal({ va: 4097, currentType: 'float' });
  ctrl.syncFromExternal({ va: 4096, notesKey: '4096:other', currentType: 'double' });
  assert.equal(ctrl.getState().draftText, 'short');
  const longArg = 'const char *' + 'value'.repeat(18);
  const proto = validateCTypeSyntax(`void (*choose(int, void (*)(int), ${longArg}))(int)`, 'function');
  assert.equal(proto.valid, true);
  const slots = buildNotesTypeSlots('9007199254740993', proto);
  assert.equal(slots['fn:0x20000000000001:ret'], 'void (*)(int)');
  assert.equal(slots['fn:0x20000000000001:arg1'], 'void (*)(int)');
  assert.equal(slots['fn:0x20000000000001:arg2'], longArg);
});

test('Type-Edit Popover: #9993 pin change during a pending draft survives the synchronous redraw', () => {
  for (const pinned of [false, true]) {
    const commits = [];
    let closed = 0;
    const ctrl = createTypeEditPopoverController({ onCommit: tx => commits.push(tx) });
    ctrl.openForTarget({ kind: 'local', name: 'count', va: '0x1000', currentType: 'int', pinned });
    const view = renderTypeEditPopover(ctrl, {
      document: createStrictMockDocument(), debounceMs: 1000, onClose: () => closed++,
    });
    const input = view.element.findAll(n => n.getAttribute('data-field') === 'type-input')[0];
    const pin = view.element.findAll(n => n.getAttribute('data-field') === 'user-pinned')[0];
    input.value = '  unsigned   long  ';
    input.dispatchEvent('input');
    assert.equal(ctrl.getState().draftText, 'int');
    pin.checked = !pinned;
    pin.dispatchEvent('change');
    assert.equal(pin.checked, !pinned);
    assert.equal(ctrl.getState().diffPreview.afterPinned, !pinned);
    view.element.findAll(n => n.className === 'hex-btn-apply')[0].click();
    assert.equal(commits.length, 1);
    assert.equal(commits[0].afterType, 'unsigned long');
    assert.equal(commits[0].afterPinned, !pinned);
    assert.equal(closed, 1);
    assert.equal(ctrl.getState().open, false);
  }
});

test('#10241 type edits wait for a save receipt and ignore late replies after teardown', async () => {
  for (const destroyBeforeSave of [false, true]) {
    const commits = [];
    let closed = 0;
    let receipt = Promise.withResolvers();
    const ctrl = createTypeEditPopoverController({ onCommit: tx => commits.push(tx) });
    ctrl.openForTarget({ kind: 'local', name: 'count', va: '0x1000', currentType: 'int' });
    const view = renderTypeEditPopover(ctrl, {
      document: createStrictMockDocument(), onClose: () => closed++, confirmSave: () => receipt.promise,
    });
    ctrl.setDraft('long');
    const apply = view.element.findAll(n => n.className === 'hex-btn-apply')[0];
    apply.click();
    assert.equal(ctrl.getState().open, true);
    assert.equal(apply.disabled, true);
    receipt.resolve('failed');
    await receipt.promise;
    assert.equal(ctrl.getState().open, true);
    assert.equal(apply.disabled, false);
    receipt = Promise.withResolvers();
    apply.click();
    assert.equal(commits.length, 1, 'retry must not duplicate the edit');
    if (destroyBeforeSave) view.destroy();
    receipt.resolve('saved');
    await receipt.promise;
    assert.equal(ctrl.getState().open, destroyBeforeSave);
    assert.equal(closed, destroyBeforeSave ? 0 : 1);
    view.destroy();
  }
});

test('Type-Edit Popover: #9993 saving may close the view without reopening it or replacing another draft', () => {
  const ctrl = createTypeEditPopoverController({ onCommit: () => ctrl.close() });
  const target = { kind: 'local', va: 4096, name: 'count', notesKey: '4096:a', currentType: 'int' };
  ctrl.openForTarget(target);
  ctrl.setDraft('long');
  assert.equal(ctrl.commit().ok, true);
  assert.equal(ctrl.getState().open, false);
  assert.equal(ctrl.getState().target.persistedType, 'long');
  ctrl.openForTarget({ ...target, va: '0x1000', notesKey: '4096:b', currentType: 'double' });
  assert.equal(ctrl.undo().ok, true);
  assert.equal(ctrl.getState().draftText, 'double');
  assert.equal(ctrl.redo().ok, true);
  assert.equal(ctrl.getState().draftText, 'double');
});

test('Type-Edit Popover: #9993 a newer same-target update supersedes a pending draft, unrelated updates do not', () => {
  const ctrl = createTypeEditPopoverController();
  ctrl.openForTarget({ kind: 'local', va: '0x1000', name: 'count', currentType: 'int' });
  const view = renderTypeEditPopover(ctrl, { document: createStrictMockDocument(), debounceMs: 1000 });
  const input = view.element.findAll(n => n.getAttribute('data-field') === 'type-input')[0];
  try {
    input.value = 'long';
    input.dispatchEvent('input');
    ctrl.syncFromExternal({ va: '0x2000', currentType: 'float' });
    assert.equal(input.value, 'long');
    ctrl.syncFromExternal({ va: '0x1000', currentType: 'short', persistedType: 'short' });
    assert.equal(input.value, 'short');
    view.flushDebouncedDraft();
    assert.equal(ctrl.getState().draftText, 'short');
  } finally {
    view.destroy();
  }
});

test('Type-Edit Popover: #9993 synchronous refresh keeps internal history, explicit reset clears it', () => {
  const target = { kind: 'local', va: '0x1000', name: 'count', currentType: 'int' };
  const refresh = (text, pinned) => ctrl.syncFromExternal({
    va: target.va, currentType: text, persistedType: text, pinned,
  });
  const ctrl = createTypeEditPopoverController({
    onCommit: tx => refresh(tx.afterType, tx.afterPinned),
    onUndo: tx => refresh(tx.beforeType, tx.beforePinned),
    onRedo: tx => refresh(tx.afterType, tx.afterPinned),
  });
  ctrl.openForTarget(target);
  ctrl.setDraft('long');
  ctrl.togglePinned(true);
  for (const op of ['commit', 'undo', 'redo']) {
    assert.equal(ctrl[op]().ok, true);
    const s = ctrl.getState();
    assert.deepEqual([s.undoDepth, s.redoDepth], op === 'undo' ? [0, 1] : [1, 0]);
    assert.equal(s.draftText, op === 'undo' ? 'int' : 'long');
    assert.equal(s.pinned, op !== 'undo');
  }
  const cleared = createTypeEditPopoverController({ onCommit: () => cleared.reset() });
  cleared.openForTarget(target);
  cleared.setDraft('long');
  cleared.commit();
  assert.equal(cleared.getState().target, null);
  assert.equal(cleared.getState().undoDepth, 0);
});

/* ── 3. Value-Slice Panel (js/ui/slice-panel.js) ─────────────── */

test('Slice Panel: event delegation, VA jump link, deobf badges, XSS safety & destroy() cleanup', () => {
  const jumped = [];
  const ctrl = createSlicePanelController({ onJumpToVa: (payload) => jumped.push(payload) });
  const doc = createStrictMockDocument();
  const view = renderSlicePanel(ctrl, { document: doc });

  const xssFunc = '"><script>alert(1)</script>';
  ctrl.openSlice({
    direction: 'backward',
    rootTarget: { va: '0x100004200', funcVa: '0x100004100', funcName: xssFunc, varName: 'x0' },
    steps: [
      {
        va: '0x100004140',
        funcVa: '0x100004100',
        funcName: xssFunc,
        expr: 'x0 = dec_str("https://api.example")',
        role: 'source',
        depth: 0,
        deobfBadges: [{ kind: 'emu-str', detail: 'MiniArm64Emu' }, { kind: 'mba', detail: '(x^y)+2*(x&y) -> x+y' }],
      },
    ],
    budgetStatus: { visitedNodes: 256, maxNodes: 256, depth: 4, maxDepth: 4, truncated: true },
  });

  assert.equal(view.element.findAll((n) => n.tagName === 'SCRIPT').length, 0);
  const vaBtn = view.element.findAll((n) => n.getAttribute('data-va') === '0x100004140')[0];
  // Event delegation: vaBtn itself has zero direct listeners; click bubbles to listEl
  assert.equal((vaBtn._getListeners('click')?.size ?? 0), 0);
  vaBtn.click();
  assert.equal(jumped.length, 1);
  assert.equal(jumped[0].va, '0x100004140');

  // After destroy(), clicking VA button or direction toggle must NOT fire
  view.destroy();
  vaBtn.click();
  assert.equal(jumped.length, 1, 'Delegated listener must not fire after destroy()');
});

/* ── 4. Export / Import Interop & Injection Hardening ────────── */

test('#9993 documents: overlap notes keep array syntax and extending tails, unions keep alternatives', () => {
  const header = exportCHeader({
    structs: [
      { name: 'Labels', size: 12, members: [
        { offset: 0, name: 'label', size: 4, type: 'uint8_t[4]' },
        { offset: 2, name: 'alias', size: 6, type: 'uint8_t[2][3]' },
        { offset: 6, name: 'shorter', size: 1, type: 'char' },
        { offset: 8, name: 'end', size: 4, type: 'uint32_t' },
      ] },
      { name: 'Choice', kind: 'union', members: [
        { offset: 0, name: 'word', size: 4, type: 'uint32_t' },
        { offset: 0, name: 'bytes', size: 4, type: 'uint8_t[4]' },
      ] },
    ],
  });
  // The later overlap policy keeps ambiguous aliases as notes, not invented live fields.
  assert.match(header, /uint8_t label\[4\];/);
  assert.match(header, /overlapping member at \+0x2: uint8_t alias\[2\]\[3\];/);
  assert.match(header, /overlapping member at \+0x6: char shorter;/);
  assert.match(header, /uint8_t _pad_0x4\[4\];/);
  assert.match(header, /union Choice \{\s+uint32_t word;[^\n]*\n\s+uint8_t bytes\[4\];/);
});

test('#9993 documents: bitfield gaps, conflicting aliases and the following byte keep their offsets', () => {
  const fields = [
    { name: 'low', offset: 0, size: 4, type: 'uint32_t', bfWidth: 2, bfLsb: 0 },
    { name: 'alias', offset: 0, size: 4, type: 'uint32_t', bfWidth: 2, bfLsb: 1 },
    { name: 'high', offset: 0, size: 4, type: 'uint32_t', bfWidth: 2, bfLsb: 4 },
    { name: 'next', offset: 4, size: 1, type: 'uint8_t' },
  ];
  const header = exportCHeader({ structs: [{ name: 'Flags', size: 8, members: fields }] });
  assert.match(header, /overlapping member at \+0x0: uint32_t alias : 2;/);
  assert.match(header, /uint32_t : 2;\s+uint32_t high : 2;/);
  assert.match(header, /uint32_t : 26;\s+uint8_t next;/);
  assert.match(header, /uint8_t _pad_0x5\[3\];/);
});

test('#9993 documents: C11 compiler checks actual byte positions after packed and aligned bitfield units', () => {
  const structs = [];
  const checks = [];
  for (const size of [1, 2, 4, 8]) {
    for (const offset of [0, 1, 2, 4]) {
      const name = 'Flags_' + size + '_' + offset;
      const field = { offset, size, type: 'uint' + (size * 8) + '_t', bfWidth: 2 };
      structs.push({ name, size: 16, members: [
        { ...field, name: 'high', bfLsb: 4 }, { ...field, name: 'low', bfLsb: 0 },
        { offset: offset + size, name: 'next', size: 1, type: 'uint8_t' },
      ] });
      checks.push(`_Static_assert(offsetof(${name}, next) == ${offset + size}, "${name} offset");`);
      checks.push(`_Static_assert(sizeof(${name}) == 16, "${name} size");`);
    }
  }
  const cc = spawnSync('cc', ['-std=c11', '-fsyntax-only', '-x', 'c', '-'], {
    input: exportCHeader({ structs }) + '\n' + checks.join('\n') + '\n', encoding: 'utf8',
  });
  assert.ifError(cc.error);
  assert.equal(cc.status, 0, cc.stderr);
});

test('#9993 documents: JSON summary size is measured in UTF-8 bytes for objects and strings', () => {
  const unit = exportDwarfSummaryJson({ binaryName: '' });
  const length = MAX_INTEROP_JSON_BYTES - Buffer.byteLength(JSON.stringify(unit));
  unit.compileUnits[0].name = '界'.repeat(Math.floor(length / 3)) + 'x'.repeat(length % 3);
  assert.equal(Buffer.byteLength(JSON.stringify(unit)), MAX_INTEROP_JSON_BYTES);
  for (const input of [unit, JSON.stringify(unit)]) assert.equal(validateDwarfSummaryJson(input).valid, true);
  unit.compileUnits[0].name += 'x';
  for (const input of [unit, JSON.stringify(unit)]) {
    const result = validateDwarfSummaryJson(input);
    assert.equal(result.valid, false);
    assert.match(result.errors[0], /size cap/);
  }
  const circular = exportDwarfSummaryJson();
  circular.self = circular;
  assert.equal(validateDwarfSummaryJson(circular).valid, false);
});

test('#9993 documents: project settings, annotations and architecture round-trip without aliasing', (t) => {
  t.mock.method(Date, 'now', () => 876);
  const model = { arch: 'custom', resume: { tabs: ['one'] }, projectAnnotations: [{ text: '日本語' }] };
  for (const bad of [false, ' ', []]) assert.equal(exportHexDbDeltaBundle(model, { updatedAt: bad }).bundle.updatedAt, 876);
  const { bundle } = exportHexDbDeltaBundle(model, { updatedAt: '0' });
  const { ok, state } = importHexDbDeltaBundle(bundle);
  assert.equal(ok, true);
  assert.equal(state.updatedAt, 0);
  assert.equal(state.fingerprint.architecture, 'custom');
  assert.deepEqual(state.resume, model.resume);
  assert.deepEqual(state.projectAnnotations, model.projectAnnotations);
  state.resume.tabs.push('two');
  state.projectAnnotations[0].text = 'changed';
  assert.deepEqual(bundle.resume, { tabs: ['one'] });
  assert.deepEqual(bundle.delta.projectAnnotations, [{ text: '日本語' }]);
  assert.equal(importHexDbDeltaBundle({ ...bundle, updatedAt: '0042' }).state.updatedAt, '0042');
  assert.equal(importHexDbDeltaBundle({ ...bundle, updatedAt: false }).state.updatedAt, null);
});

test('#9993 documents: section sizes at the safe integer boundary survive binary and base64 round-trips', () => {
  const sizes = [0n, 9007199254740991n, 9007199254740992n, 9007199254740993n];
  const encoded = exportBinExport2({ sections: sizes.map((size, i) => ({ size, address: BigInt(i) })) });
  for (const input of [encoded.bytes, encoded.base64]) {
    const result = importBinExport2(input);
    assert.equal(result.ok, true);
    assert.deepEqual(result.model.sections.map((s) => s.size), [0, Number.MAX_SAFE_INTEGER, ...sizes.slice(2)]);
    assert.deepEqual(result.model.sections.map((s) => s.address), ['0x0', '0x1', '0x2', '0x3']);
  }
});

test('Export Interop: C header & Frida injection defense, 64-bit BigInt VAs, deep validation & destroy() cleanup', () => {
  const highVa1 = '0xffff000010000004';
  const highVa2 = '0xffff000010000020';
  const model = {
    binarySha256: 'deadbeef1234',
    binaryName: 'game_arm64',
    arch: 'arm64',
    imageBase: '0xffff000010000000',
    enums: [{ name: 'ItemKind', values: [{ name: 'ITEM_NONE', value: 0 }, { name: 'ITEM_SWORD', value: 1 }] }],
    structs: [
      {
        name: 'Outer',
        size: 32,
        align: 8,
        members: [
          { offset: 0, name: 'inner', type: 'Inner', size: 8 },
          // C header injection payload in member type
          { offset: 8, name: 'evil_field', type: 'int; #include <evil.h> //', size: 4 },
          { offset: 12, name: 'flags', type: 'uint32_t', size: 4, bfLsb: 0, bfWidth: 4 },
        ],
      },
      {
        name: 'Inner',
        size: 8,
        align: 8,
        members: [{ offset: 0, name: 'id', type: 'uint64_t', size: 8 }],
      },
    ],
    globals: [{ va: highVa2, name: 'g_evil', type: 'int; system("id");' }],
    functions: [
      {
        va: highVa1,
        name: 'foo"); alert(1); //\u2028evil_line()',
        sig: 'void evil(void) { system("id"); }',
        comment: 'tick */ injection',
        pinned: true,
        params: [{ name: 'p"); pwn(); //', type: 'char *' }],
      },
    ],
    shiftedPtrs: [{ varKey: 'arg:0', parentType: 'Outer', shiftOffset: 12 }],
  };

  // C header injection must be Fail-Closed sanitized
  const header = exportCHeader(model);
  assert.equal(header.includes('#include <evil.h>'), false);
  assert.equal(header.includes('system("id")'), false);
  assert.ok(header.includes('uint32_t evil_field;'));
  assert.ok(header.includes('extern uintptr_t g_evil;'));
  assert.ok(header.indexOf('struct Inner {') < header.indexOf('struct Outer {'));

  // Frida snippet must serialize fn name and param name with JSON.stringify and strip U+2028/newlines from comments
  const frida = exportFridaSnippet(model.functions[0], model);
  assert.ok(frida.includes('base.add(0x4)'), '64-bit BigInt RVA must be exact (0x4)');
  assert.equal(frida.includes('\u2028'), false);
  assert.ok(frida.includes('console.log("[enter]", "foo\\"); alert(1); //\\u2028evil_line()")')
    || frida.includes(JSON.stringify(model.functions[0].name)));

  // Deep validation & deep clone in importInteropJson
  const badEnum = importInteropJson({
    schema: INTEROP_SCHEMA_ID,
    functions: [],
    structs: [],
    globals: [],
    enums: [{ name: 'E', values: [{ name: 'A', value: 'not-an-int' }] }],
  });
  assert.equal(badEnum.ok, false);

  const validInterop = exportInteropJson(model);
  const imp = importInteropJson(validInterop);
  assert.equal(imp.ok, true);
  // Deep clone check: mutating source does not mutate imported model
  validInterop.enums[0].values[0].name = 'MUTATED';
  assert.equal(imp.model.enums[0].values[0].name, 'ITEM_NONE');

  // Modal destroy() aborts listeners
  const modalCtrl = createExportInteropController({ model });
  const doc = createStrictMockDocument();
  const modalView = renderExportInteropModal(modalCtrl, { document: doc });
  modalCtrl.open({ format: 'c-header' });
  modalView.destroy();
  const tabBtn = modalView.element.findAll((n) => n.getAttribute('data-format') === 'interop-json')[0];
  tabBtn.click();
  assert.equal(modalCtrl.getState().format, 'c-header', 'Modal listeners must not fire after destroy()');
});

/* ── 5. delta-session.js v1->v2, 512 KiB, Proto Pollution & Mutual Round-Trip */

test('delta-session.js: v1->v2 migration, 512 KiB cap, prototype pollution, pinnedMasks & export-interop round-trip', () => {
  // DELTA-SLICE: the alternate export dialog must retain the same slice
  // identity and reject an import after a live switch without publishing it.
  const fingerprint = { sha256:'abcdef0123456789', sliceIndex:0, uuid:'AA', architecture:'arm64' };
  const portable = exportHexDbDeltaBundle({ fingerprint });
  const restored = importHexDbDeltaBundle(portable.json);
  assert.equal(restored.state.fingerprint.sliceIndex, 0);
  assert.equal(restored.state.fingerprint.uuid, 'AA');
  let current = fingerprint;
  let applied = 0;
  const modal = createExportInteropController({
    currentFingerprint: () => current,
    onImportApplied: () => { applied++; },
  });
  modal.open({ format:'hexdb-delta-v2', deltaState:{ fingerprint } });
  for (current of [null, { ...fingerprint, sha256:null }, { ...fingerprint, sha256:'1234' },
    { ...fingerprint, sliceIndex:1 }, { ...fingerprint, uuid:'BB' }]) {
    assert.equal(modal.applyImport(portable.json).ok, false);
    assert.equal(applied, 0);
  }
  current = { ...fingerprint, uuid:'aa' };
  assert.equal(modal.applyImport(portable.json).ok, true);
  assert.equal(applied, 1);

  // 1. Mutual round-trip: exportHexDbDeltaBundle -> parseDeltaJson -> serializeDeltaJson -> importHexDbDeltaBundle
  const exported = exportHexDbDeltaBundle({
    binarySha256: 'abcdef0123456789',
    binaryName: 'sample.bin',
    names: { '0x100004000': 'main_entry' },
    displayHints: { '0x100004010': { radix: 'hex' } },
    manualSegments: [{ startVa: '0x100004000', byteLen: 16, kind: MANUAL_SEG_KINDS.CODE }],
    funcChunks: [{ funcVa: '0x100004000', startVa: '0x100009000', endVa: '0x100009040' }],
    customAbis: [{ funcVa: '0x100004000', cc: '__usercall', spPurgeBytes: 16, args: [{ decl: 'void *ctx', loc: 'x20' }] }],
    stackSlotOverrides: [{ funcVa: '0x100004000', spOffset: 32, byteSize: 8, type: 'uint64_t' }],
    shiftedPtrs: [{ funcVa: '0x100004000', varKey: 'arg:0', parentType: 'Node', shiftOffset: 16 }],
    pinnedMasks: { '0x100004000': 0x7ffff },
  });

  const parsedByDelta = parseDeltaJson(exported.json);
  assert.equal(parsedByDelta.ok, true, `parseDeltaJson failed: ${parsedByDelta.error}`);
  assert.equal(parsedByDelta.record.version, DELTA_SESSION_VERSION);
  assert.equal(parsedByDelta.record.delta.manualSegments.length, 1);
  assert.equal(parsedByDelta.record.delta.customAbis.length, 1);
  assert.equal(parsedByDelta.record.delta.stackSlotOverrides.length, 1);
  assert.equal(parsedByDelta.record.delta.shiftedPtrs.length, 1);
  assert.equal(parsedByDelta.record.delta.pinnedMasks['0x100004000'], 0x7ffff);
  assert.ok(countDeltaItems(parsedByDelta.record.delta) >= 7);

  const reserialized = serializeDeltaJson(parsedByDelta.record);
  const backToInterop = importHexDbDeltaBundle(reserialized);
  assert.equal(backToInterop.ok, true);
  assert.equal(backToInterop.state.pinnedMasks['0x100004000'], 0x7ffff);

  // 2. Lossless v1->v2 migration of structOverrides (both array and object forms)
  const v1ArrayJson = JSON.stringify({
    format: DELTA_SESSION_FORMAT,
    version: 1,
    fingerprint: { sha256: 'aabbcc' },
    delta: {
      structOverrides: [{ va: '0x100005000', size: 24, structName: 'LegacyArr' }],
    },
  });
  const m1 = parseDeltaJson(v1ArrayJson);
  assert.equal(m1.ok, true);
  assert.equal(m1.record.delta.manualSegments.length, 1);
  assert.equal(m1.record.delta.manualSegments[0].startVa, '0x100005000');
  assert.equal(m1.record.delta.manualSegments[0].structName, 'LegacyArr');

  const v1ObjJson = JSON.stringify({
    format: DELTA_SESSION_FORMAT,
    version: 1,
    fingerprint: { sha256: 'aabbcc' },
    delta: {
      structOverrides: { '0x100006000': { size: 16, structName: 'LegacyObj' } },
    },
  });
  const m2 = parseDeltaJson(v1ObjJson);
  assert.equal(m2.ok, true);
  assert.equal(m2.record.delta.manualSegments.length, 1);
  assert.equal(m2.record.delta.manualSegments[0].startVa, '0x100006000');

  // 3. serializeDeltaJson > 512 KiB throws
  const hugeAnnotations = Array.from({ length: 700 }, (_, i) => ({ id: i, text: 'A'.repeat(1000) }));
  assert.throws(
    () => serializeDeltaJson({ delta: { projectAnnotations: hugeAnnotations } }),
    (err) => err && err.code === 'DELTA_JSON_TOO_LARGE',
  );

  // 4. parseDeltaJson & _readLsRecents reject prototype pollution
  const pollutedDelta = '{"format":"hex-delta-session","version":2,"delta":{"__proto__":{"pwn":1}}}';
  const polRes = parseDeltaJson(pollutedDelta);
  assert.equal(polRes.ok, false);
  assert.equal(polRes.error, 'delta-json-forbidden-key');

  const fakeLs = new Map([
    ['hex.delta.v1.recents', '[{"deltaKey":"k1","__proto__":{"polluted":true}}]'],
  ]);
  const store = new DeltaSessionStore({
    indexedDB: null,
    localStorage: {
      getItem: (k) => fakeLs.get(k) ?? null,
      setItem: (k, v) => fakeLs.set(k, v),
      removeItem: (k) => fakeLs.delete(k),
      get length() { return fakeLs.size; },
      key: (i) => [...fakeLs.keys()][i] ?? null,
    },
  });
  assert.deepEqual(store._readLsRecents(), []);
});

/* ── 6. Manual Recovery Popover (BigInt 64-bit VA & destroy()) ─ */

test('Manual Recovery Popover: 64-bit BigInt VAs, validators, undo/redo, XSS safety & destroy() cleanup', () => {
  assert.equal(validateManualSegment({ startVa: '0xffff000010000002', byteLen: 4, kind: MANUAL_SEG_KINDS.CODE }, { arch: 'arm64' }).valid, false);
  assert.equal(validateManualSegment({ startVa: '0xffff000010000004', byteLen: 4, kind: MANUAL_SEG_KINDS.CODE }, { arch: 'arm64' }).valid, true);
  assert.equal(validateFuncChunk({ funcVa: '0xffff000010000000', startVa: '0xffff000010000004', endVa: '0xffff000010000008' }).valid, true);
  assert.equal(
    validateCustomAbi({
      funcVa: '0x1000',
      signature: 'int64_t __userpurge f@<x0>(void *a@<x20>, uint64_t b@<0x10[sp]>) __purge(0x10)',
    }).valid,
    true,
  );
  assert.equal(
    validateStackSlotOverride({ funcVa: '0x1000', spOffset: 16, byteSize: 8, type: 'uint64_t', forceSplit: true, forceMerge: true }).valid,
    false,
  );
  const shifted = validateShiftedPtr({ funcVa: '0x1000', varKey: 'arg:0', parentType: 'Node', shiftOffset: 24 });
  assert.equal(shifted.valid, true);
  assert.equal(shifted.normalized.pathB, 'HEX_CONTAINER_OF(arg:0, Node, 0x18)');

  const ctrl = createManualRecoveryPopoverController({ arch: 'arm64' });
  const doc = createStrictMockDocument();
  const view = renderManualRecoveryPopover(ctrl, { document: doc });

  ctrl.open('stack');
  assert.equal(ctrl.setStackSlotOverride({
    funcVa: '0xffff000010000004',
    spOffset: 32,
    byteSize: 8,
    type: 'uint64_t',
    name: '<img onerror=alert(1)>',
    forceSplit: true,
  }).ok, true);
  assert.equal(view.element.findAll((n) => n.tagName === 'IMG').length, 0);
  assert.ok(view.element.collectText().includes('<img onerror=alert(1)>'));

  view.destroy();
  const segTabBtn = view.element.findAll((n) => n.getAttribute('data-tab') === 'segment')[0];
  segTabBtn.click();
  assert.equal(ctrl.getState().activeTab, 'stack', 'Manual recovery listeners must not fire after destroy()');
});

test('#9993 recovery form submits to the live controller and validates before recording history', () => {
  const ctrl = createManualRecoveryPopoverController();
  const view = renderManualRecoveryPopover(ctrl, { document: createStrictMockDocument(), targetVa: 0n });
  try {
    ctrl.open('segment');
    const byRole = (role) => view.element.findAll((n) => n.getAttribute('data-role') === role)[0];
    const form = byRole('segment-form');
    const [start, len, kind] = form.children.slice(0, 3).map(field => field.children[0]);
    let submits = 0;
    const submit = () => form.dispatchEvent('submit', { preventDefault() { submits++; } });
    const defaultVa = start.value;
    start.value = ' 0x1000 ';
    len.value = '4';
    kind.value = String(MANUAL_SEG_KINDS.CODE);
    submit();
    assert.equal(ctrl.exportState().manualSegments[0].startVa, '0x1000');
    assert.match(byRole('entry-list').collectText(), /0x1000 .*4B/);
    len.value = '8';
    submit();
    assert.deepEqual(ctrl.exportState().manualSegments.map((x) => x.byteLen), [8]);
    assert.equal(ctrl.undo().ok, true);
    for (const bad of ['', '4e0', '4.0', '6']) {
      len.value = bad;
      submit();
      assert.match(byRole('error-banner').textContent, /byteLen/);
      assert.equal(ctrl.getState().canRedo, true);
    }
    assert.equal(ctrl.redo().ok, true);
    assert.match(byRole('entry-list').collectText(), /0x1000 .*8B/);
    assert.equal(submits, 6);
    assert.equal(defaultVa, '0');
  } finally {
    view.destroy();
  }
});

test('#9993 recovery integer fields reject coercion and retain decimal, signed hex, bigint and size aliases', () => {
  const seg = { startVa: 0n, size: '0x10', kind: '1' };
  const slot = { spOffset: '-0x20', byteSize: 8n, type: 'long' };
  const ptr = { varKey: 'p', parentType: 'Node', shiftOffset: '-24' };
  const abi = { funcVa: 0, spPurgeBytes: '0x10' };
  const updates = [
    [validateManualSegment, seg, 'byteLen'], [validateManualSegment, seg, 'kind'],
    [validateStackSlotOverride, slot, 'spOffset'], [validateStackSlotOverride, slot, 'byteSize'],
    [validateStackSlotOverride, slot, 'arrayLen'], [validateShiftedPtr, ptr, 'shiftOffset'],
    [validateCustomAbi, abi, 'spPurgeBytes'],
  ];
  for (const [validate, valid, key] of updates) {
    for (const bad of [null, false, true, '', '  ', '16e0', '1.0', [16], 1.5, Infinity, NaN, 2n ** 1024n]) {
      assert.equal(validate({ ...valid, [key]: bad }).valid, false, key);
    }
  }
  assert.equal(validateManualSegment(seg).normalized.byteLen, 16);
  assert.equal(validateStackSlotOverride(slot).normalized.spOffset, -32);
  assert.equal(validateShiftedPtr(ptr).normalized.shiftOffset, -24);
  assert.equal(validateCustomAbi(abi).normalized.spPurgeBytes, 16);
  assert.equal(validateManualSegment({ ...seg, startVa: [0] }).valid, false);
});

test('#9993 recovery compares physical aliases within and across argument pairs, not with the return', () => {
  const abi = (args) => validateCustomAbi({ funcVa: 0, retLoc: 'x0', args });
  for (const [a, b] of [['X0', 'w0'], ['q1', 'v1'], ['b3', 's3'], ['rax', 'EAX']]) {
    assert.equal(abi([a + ':' + b]).valid, false);
    assert.equal(abi([a, { loc: b }]).valid, false);
  }
  assert.equal(abi(['x1:x2', 'W2']).valid, false);
  assert.equal(abi(['x1:x2:x3']).valid, false);
  assert.equal(abi(['x0', 'v0', 'x2:x1', '16[sp]']).valid, true);
  assert.equal(validateCustomAbi({ funcVa: 0, signature: 'void __usercall f(int a@<x0>, int b@<w0>)' }).valid, false);
});

test('#9993 recovery no-op removal/detach preserves history, observers, and redo', () => {
  const changes = [];
  const ctrl = createManualRecoveryPopoverController({ onChange: (_, m) => changes.push(m.source) });
  let emitted = 0;
  ctrl.subscribe(() => emitted++);
  assert.equal(ctrl.addOrUpdateManualSegment({ startVa: 0, byteLen: 4, kind: 1 }).ok, true);
  assert.equal(ctrl.addOrUpdateFuncChunk({ funcVa: 4, startVa: 8, endVa: 12 }).ok, true);
  assert.equal(ctrl.setCustomAbi({ funcVa: 4, args: ['x0'] }).ok, true);
  const remove = [() => ctrl.removeManualSegment('0x0'), () => ctrl.detachFuncChunk('4', '0x08'), () => ctrl.removeCustomAbi(4n)];
  for (const operation of remove) assert.deepEqual(operation(), { ok: true, changed: true });
  assert.equal(ctrl.addOrUpdateManualSegment({ startVa: 32, byteLen: 4, kind: 1 }).ok, true);
  assert.equal(ctrl.undo().ok, true);
  const before = ctrl.getState();
  for (const operation of [...remove, () => ctrl.detachFuncChunk(4, 32)]) {
    assert.deepEqual(operation(), { ok: true, changed: false });
  }
  assert.deepEqual(ctrl.getState(), before);
  assert.equal(emitted, 8);
  assert.equal(changes.length, 8);
  assert.equal(ctrl.redo().ok, true);
  assert.equal(ctrl.exportState().manualSegments[0].startVa, '0x20');
});

test('#9993 recovery revalidates all five collections, round-trips zero shifts and isolates nested snapshots', () => {
  const ctrl = createManualRecoveryPopoverController();
  const seg = { startVa: '0x10', byteLen: 4, kind: 1 };
  const chunk = { funcVa: 4, startVa: 8, endVa: 12 };
  const slot = { type: 'char', spOffset: -4, byteSize: 1 };
  const ptr = { parentType: 'Item', varKey: 'ctx', shiftOffset: 0, allowZeroShift: true };
  const abi = { funcVa: 0, args: [{ loc: 'x0' }] };
  const junk = [null, 4, [], {}];
  const snap = ctrl.loadState({
    manualSegments: [...junk, seg, { ...seg, kind: '' }],
    funcChunks: [...junk, chunk, { ...chunk, endVa: 4 }],
    stackSlotOverrides: [...junk, slot, { ...slot, arrayLen: false }],
    shiftedPtrs: [...junk, ptr, { ...ptr, shiftOffset: null }],
    customAbis: [...junk, abi, { ...abi, args: {} }, { ...abi, args: [null] }, { ...abi, args: [{ loc: ['x0'] }] }],
  });
  const normalized = ctrl.exportState();
  for (const rows of Object.values(normalized)) assert.equal(rows.length, 1);
  assert.equal(snap.canUndo || snap.canRedo, false);
  abi.args[0].loc = 'x2';
  assert.equal(snap.customAbis[0].args[0].loc, 'x0');
  assert.throws(() => { snap.customAbis[0].args[0].loc = 'x3'; }, TypeError);
  assert.throws(() => snap.customAbis[0].args.pop(), TypeError);
  assert.deepEqual(ctrl.exportState(), normalized);
  ctrl.loadState(JSON.parse(JSON.stringify(normalized)));
  assert.deepEqual(ctrl.exportState(), normalized);
});

/* ── 7. Gate E 10-Axis Scorecard (Fail-Closed UNMEASURED vs PASS) */

test('Gate E Scorecard: default local probe reports UNMEASURED (exit 1), NaN/missing UI FAIL, and full --input PASS (exit 0)', () => {
  assert.equal(GATE_E_AXES.length, 10);

  // 1. Default local probe (no --input): probes real wasm + UI files, unmeasured external axes -> UNMEASURED (exit 1)
  const localMetrics = collectLocalMetrics(REPO_ROOT);
  assert.equal(localMetrics['export-ui-interop-rollback-parity'].primaryNavLength, 4);
  assert.equal(localMetrics['export-ui-interop-rollback-parity'].missingUiFiles, 0);
  assert.equal(localMetrics['export-ui-interop-rollback-parity'].uiXssSinkCount, 0);
  assert.equal(localMetrics['export-ui-interop-rollback-parity'].exportInteropRoundTripRate, 1.0);
  assert.equal(localMetrics['export-ui-interop-rollback-parity'].wasmExternalImports, 0);
  assert.ok(localMetrics['hexdb-memory-budgets'].wasmSizeRawMib > 0);
  assert.ok(localMetrics['hexdb-memory-budgets'].wasmSizeGzipKib > 0);

  const defaultResult = evaluateGateEScorecard(localMetrics);
  assert.equal(defaultResult.schema, GATE_E_SCHEMA_ID);
  assert.equal(defaultResult.verdict, 'UNMEASURED');
  assert.equal(defaultResult.passed, false);
  assert.equal(defaultResult.exitCode, 1);
  assert.ok(defaultResult.summary.axesUnmeasured > 0);
  assert.equal(defaultResult.summary.disqualifiers, 0);

  // 2. NaN / non-numeric metric and missing UI file -> immediate disqualifier FAIL
  const badMetrics = buildFullPassingGateEMetrics();
  badMetrics['struct-bitfield-union'].falseCertaintyRate = Number.NaN;
  badMetrics['export-ui-interop-rollback-parity'].missingUiFiles = 1;
  const nanFail = evaluateGateEScorecard(badMetrics);
  assert.equal(nanFail.verdict, 'FAIL');
  assert.equal(nanFail.exitCode, 1);
  assert.ok(nanFail.summary.disqualifiers >= 2);

  // 3. Complete passing --input -> BEYOND_IDA_TOTAL_PASS (exit 0)
  const fullPassMetrics = buildFullPassingGateEMetrics();
  const passResult = evaluateGateEScorecard(fullPassMetrics);
  assert.equal(passResult.verdict, 'BEYOND_IDA_TOTAL_PASS');
  assert.equal(passResult.exitCode, 0);
  assert.equal(passResult.summary.axesPassed, 10);
  assert.equal(formatGateEJson(passResult), formatGateEJson(evaluateGateEScorecard(fullPassMetrics)));
  assert.ok(formatGateETable(passResult).includes('BEYOND_IDA_TOTAL_PASS'));

  // 4. CLI checks: default run -> exit 1 (UNMEASURED), --input passing -> exit 0 (BEYOND_IDA_TOTAL_PASS)
  const scriptPath = path.join(REPO_ROOT, 'tools/validation/public-benchmark/gate-e-scorecard.mjs');
  const cliDefault = spawnSync(process.execPath, [scriptPath, '--format', 'json'], { encoding: 'utf8' });
  assert.equal(cliDefault.status, 1, 'Default CLI without --input must exit 1 (UNMEASURED)');
  assert.equal(JSON.parse(cliDefault.stdout).verdict, 'UNMEASURED');

  const tmpPass = path.join(os.tmpdir(), `gate-e-pass-${Date.now()}.json`);
  fs.writeFileSync(tmpPass, JSON.stringify(fullPassMetrics), 'utf8');
  try {
    const cliPass = spawnSync(process.execPath, [scriptPath, '--input', tmpPass, '--format', 'json'], { encoding: 'utf8' });
    assert.equal(cliPass.status, 0, cliPass.stderr);
    assert.equal(JSON.parse(cliPass.stdout).verdict, 'BEYOND_IDA_TOTAL_PASS');
  } finally {
    fs.unlinkSync(tmpPass);
  }
});

test('#10172: same-name type targets at the same function address stay distinct', t => {
  const ctrl = createTypeEditPopoverController();
  const view = renderTypeEditPopover(ctrl, { document: createStrictMockDocument() });
  t.after(() => view.destroy());
  const badge = view.element.findAll(n => n.className === 'hex-popover-target-badge')[0];
  const labels = [['function'], ['param', 'v1'], ['local', 'v1'], ['local', 'v2']].map(([kind, varKey]) => {
    ctrl.openForTarget({ kind, name: 'count', va: 0x1000n, varKey });
    assert.match(badge.textContent, /count/);
    assert.match(badge.textContent, /0x1000/);
    assert.equal(badge.title, 'count');
    return badge.textContent;
  });
  assert.equal(new Set(labels).size, labels.length);
});

test('DELTA-SLICE: workbench exports the active slice and rechecks the live target on import', (t) => {
  const doc = createStrictMockDocument();
  const original = { sha256: 'a'.repeat(64), sliceIndex: 0, uuid: 'aa' };
  let fingerprint = original;
  let loading = false;
  const wb = new V6Workbench({
    store: { get: key => key === 'fileLoading' ? loading : null },
    _currentDeltaFingerprint: () => fingerprint,
  });
  t.after(() => wb.dispose());
  wb.displayHints.saved = 'hex';
  const modal = wb.openExportInteropModal({
    format: 'hexdb-delta-v2', document: doc, container: doc.createElement('div'),
  });
  assert.equal(modal.mounted, true);
  const ctrl = wb.exportInteropController;
  const raw = ctrl.getState().previewText;
  const { sha256, sliceIndex, uuid } = JSON.parse(raw).fingerprint;
  assert.deepEqual({ sha256, sliceIndex, uuid }, original);
  wb.displayHints.saved = 'changed';
  loading = true;
  assert.equal(ctrl.applyImport(raw).ok, false);
  assert.equal(wb.displayHints.saved, 'changed');
  loading = false;
  fingerprint = { ...original, sliceIndex: 1 };
  assert.equal(ctrl.applyImport(raw).ok, false);
  assert.equal(wb.displayHints.saved, 'changed');
  fingerprint = original;
  assert.equal(ctrl.applyImport(raw).ok, true);
  assert.equal(wb.displayHints.saved, 'hex');

  // #10297: older exports have no file identity. Only explicit consent
  // may replace local settings, and never override a known mismatch.
  const legacy = exportHexDbDeltaBundle({ displayHints:{ saved:'legacy' } }).json;
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'confirm');
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'confirm', prior);
    else delete globalThis.confirm;
  });
  globalThis.confirm = undefined;
  const noSlice = exportHexDbDeltaBundle({ fingerprint:{ sha256:original.sha256 } }).json;
  assert.equal(ctrl.applyImport(noSlice).ok, false);
  assert.equal(ctrl.applyImport(legacy).ok, false);
  assert.equal(wb.displayHints.saved, 'hex');
  let prompts = 0, accepted = false;
  globalThis.confirm = () => { prompts++; return accepted; };
  assert.equal(ctrl.applyImport(legacy).ok, false);
  assert.equal(wb.displayHints.saved, 'hex');
  assert.equal(prompts, 1);
  accepted = true;
  fingerprint = { ...original, sliceIndex:1 };
  assert.equal(ctrl.applyImport(raw).ok, false);
  assert.equal(prompts, 1);
  assert.equal(ctrl.applyImport(legacy).ok, true);
  assert.equal(prompts, 2);
  assert.equal(wb.displayHints.saved, 'legacy');
});
