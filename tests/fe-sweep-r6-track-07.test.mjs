import test from 'node:test';
import assert from 'node:assert/strict';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { exportCHeader } from '../js/ui/export-interop.js';

function makeFakeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    className: '',
    textContent: '',
    attributes: new Map(),
    dataset: {},
    style: {},
    children: [],
    parentNode: null,
    isConnected: true,
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    getAttribute(k) { return this.attributes.get(k) ?? null; },
    removeAttribute(k) { this.attributes.delete(k); },
    appendChild(child) {
      if (child.parentNode && Array.isArray(child.parentNode.children)) {
        const i = child.parentNode.children.indexOf(child);
        if (i >= 0) child.parentNode.children.splice(i, 1);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    },
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
      this.isConnected = false;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  return el;
}

function collectText(node) {
  if (!node) return '';
  let out = node.textContent || '';
  for (const c of node.children || []) out += ' ' + collectText(c);
  return out;
}

test('R6-T7-01: undoTypeEdit / redoTypeEdit / importV2DeltaFields sync manualRecoveryController to prevent zombie resurrection', () => {
  const wb = new V6Workbench({});

  // Add a manual segment through controller -> populates store & typeTx
  wb.manualRecoveryController.addOrUpdateManualSegment({
    startVa: '0x1000',
    byteLen: 0x100,
    fileOffset: 0,
    kind: 1, name: 'seg_one',
  });
  assert.equal(wb.exportV2DeltaFields().manualSegments.length, 1);
  assert.equal(wb.manualRecoveryController.getState().manualSegments.length, 1);

  // Undo via V6Workbench -> store becomes empty AND manualRecoveryController must sync to empty
  const undoRes = wb.undoTypeEdit();
  assert.equal(undoRes.ok, true);
  assert.equal(wb.exportV2DeltaFields().manualSegments.length, 0);
  assert.equal(wb.manualRecoveryController.getState().manualSegments.length, 0);

  // Adding a second segment must NOT resurrect seg_one
  wb.manualRecoveryController.addOrUpdateManualSegment({
    startVa: '0x2000',
    byteLen: 0x80,
    fileOffset: 0x100,
    kind: 1, name: 'seg_two',
  });
  const segs = wb.exportV2DeltaFields().manualSegments;
  assert.equal(segs.length, 1);
  assert.equal(segs[0].startVa, '0x2000');

  // Direct importV2DeltaFields (e.g. hexdb-delta-v2 import) also syncs manualRecoveryController
  wb.importV2DeltaFields({
    manualSegments: [{ startVa: '0x3000', byteLen: 0x40, fileOffset: 0x200, kind: 1, name: 'imported_seg' }],
  });
  assert.equal(wb.manualRecoveryController.getState().manualSegments.length, 1);
  assert.equal(wb.manualRecoveryController.getState().manualSegments[0].startVa, '0x3000');
});

test('R6-T7-02: mountBeginnerWorkflowPanel resets activeFuncVa on binary switch and detach', async () => {
  const wb = new V6Workbench({});
  const doc = {
    createElement: (tag) => makeFakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
  };
  const container = makeFakeElement('div');
  await wb.onBinaryReady({ sha256: 'bin-A' });

  const handle = wb.mountBeginnerWorkflowPanel(container, { doc });
  handle.setActiveFunction('0xdeadbeef');
  assert.match(collectText(container), /deadbeef/i);

  // Switch to bin-B -> activeFuncVa from bin-A must be cleared
  await wb.onBinaryReady({ sha256: 'bin-B' });
  assert.doesNotMatch(collectText(container), /deadbeef/i);

  // Set again in bin-B, then detach -> must also clear
  handle.setActiveFunction('0xcafebabe');
  assert.match(collectText(container), /cafebabe/i);
  wb.detach();
  assert.doesNotMatch(collectText(container), /cafebabe/i);

  handle.destroy();
});

test('R6-T7-03: _buildInteropState resolves notes.types stored under hex vaHex when notes.names uses decimal keys', () => {
  const notes = {
    names: new Map([['4096', 'my_func']]),
    types: new Map([['0x1000', 'int my_func(int a)']]),
    structs: [],
  };
  const wb = new V6Workbench({ notes });
  const state = wb._buildInteropState();
  assert.equal(state.functions.length, 1);
  assert.deepEqual(state.functions[0], {
    va: '0x1000',
    name: 'my_func',
    sig: 'int my_func(int a)',
  });
});

test('R6-T7-04: exportCHeader does not emit _opaque[1] after tail pad for empty sized struct', () => {
  const header = exportCHeader({
    structs: [{ name: 'OpaqueBuf', size: 16, members: [] }],
  });
  assert.match(header, /uint8_t _pad_0x0\[16\];/);
  assert.doesNotMatch(header, /_opaque\[1\]/);

  // Zero-sized empty struct still emits _opaque[1] so C compilers accept it
  const emptyHeader = exportCHeader({
    structs: [{ name: 'EmptyTag', size: 0, members: [] }],
  });
  assert.match(emptyHeader, /uint8_t _opaque\[1\];/);
});
