import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../../../js/app.js';
import { NoteStore } from '../../../js/names.js';
import { PatchSet } from '../../../js/patch.js';
import { V6Workbench } from '../../../js/ui/v6-workbench-bridge.js';

test('composed UX: patch-toggle, type and variable edits share chronological history and discard redo branches', () => {
  const previous = globalThis.document;
  const element = () => ({ className: '', textContent: '', style: {}, setAttribute() {}, addEventListener() {}, append() {}, remove() {}, querySelectorAll: () => [], children: [] });
  globalThis.document = { createElement: element, createTextNode: () => ({}), getElementById: element, querySelector: () => null, dispatchEvent: () => true };
  const addr = 0x100000490n, off = 0x490n;
  const notes = new NoteStore('qa-composed-history', [], { storage: null, enableSync: false });
  const app = Object.assign(Object.create(App.prototype), {
    notes, patches: new PatchSet(), symbols: { rename() {} }, store: { set() {} },
    _undoStack: [], _redoStack: [], _undoLimit: 20, _applyingUndo: false,
    _applyingTypeTx: false, _editHistorySeq: 0, _undoSeq: 0,
    syncSymbolsStore() {}, updateChrome() {},
  });
  let wb;
  try {
    wb = new V6Workbench(app);
    app.v6 = wb;
    app.patches.add(off, Uint8Array.of(0x1f, 0x20, 0x03, 0xd5),
      Uint8Array.of(0x00, 0x00, 0x80, 0xd2), { addr });
    // Existing active patch; the first history entry is its toggle.
    app.patches.setEnabled(off, false);
    assert.equal(app.recordUndo({ type: 'patch-toggle', changes: [{ offset: off, beforeEnabled: true, afterEnabled: false }] }), true);
    wb.openTypeEditPopover({ va: addr, name: '_apply_damage' });
    wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1)');
    assert.equal(wb.typeEditController.commit().ok, true);
    notes.setVarName(addr, 'a1', 'dmg');
    assert.equal(app.recordUndo({ type: 'var', addr, varKey: 'a1', before: '', after: 'dmg' }), true);

    assert.equal(app.undoEdit(), true);
    assert.equal(notes.varName(addr, 'a1'), null);
    assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1)');
    assert.equal(app.undoEdit(), true);
    assert.equal(notes.types.has('0x100000490'), false);
    assert.equal(app.patches.isEnabled(off), false);
    assert.equal(app.undoEdit(), true);
    assert.equal(app.patches.isEnabled(off), true);

    assert.equal(app.redoEdit(), true);
    assert.equal(app.patches.isEnabled(off), false);
    assert.equal(app.redoEdit(), true);
    assert.equal(notes.types.has('0x100000490'), true);
    assert.equal(app.redoEdit(), true);
    assert.equal(notes.varName(addr, 'a1'), 'dmg');

    assert.equal(app.undoEdit(), true);
    assert.equal(app.undoEdit(), true);
    app.patches.setEnabled(off, true);
    assert.equal(app.recordUndo({ type: 'patch-toggle', changes: [{ offset: off, beforeEnabled: false, afterEnabled: true }] }), true);
    assert.equal(app.redoEdit(), false);
    assert.equal(wb.typeTx.canRedo(), false);
    assert.equal(notes.types.has('0x100000490'), false);
    assert.equal(notes.varName(addr, 'a1'), null);
  } finally {
    wb?.dispose();
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});
