import test from 'node:test';
import assert from 'node:assert/strict';

import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import {
  validateCTypeSyntax,
  createTypeEditPopoverController,
  renderTypeEditPopover,
} from '../js/ui/type-edit-popover.js';
import {
  MAX_MANUAL_SEGMENTS,
  createManualRecoveryPopoverController,
  renderManualRecoveryPopover,
} from '../js/ui/manual-recovery-popover.js';
import {
  INTEROP_SCHEMA_ID,
  HEXDB_DELTA_FORMAT,
  HEXDB_DELTA_VERSION,
  validateInteropJson,
  validateHexDbDeltaBundle,
  exportDwarfSummaryJson,
  createExportInteropController,
  renderExportInteropModal,
} from '../js/ui/export-interop.js';
import { attachTokenHighlight } from '../js/ui/decompiler-provenance.js';
import { sizeOfType } from '../js/types-legacy.js';
import { buildBeginnerFunctionCard } from '../js/ui/function-analysis-presentation.js';
import {
  createPinpointWorkerClient,
  makePinpointAccessScanner,
} from '../js/ui/pinpoint-runtime.js';

function createMockElement(tag, doc) {
  const attrs = new Map();
  const listeners = new Map();
  let _value = '';
  let _valueSets = 0;
  let _className = '';
  const el = {
    tagName: tag.toUpperCase(),
    ownerDocument: doc,
    parentNode: null,
    children: [],
    disabled: false,
    checked: false,
    type: '',
    textContent: '',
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
      contains(c) {
        return _className.split(/\s+/).filter(Boolean).includes(c);
      },
      toggle(c, force) {
        const has = this.contains(c);
        const next = force !== undefined ? Boolean(force) : !has;
        if (next) this.add(c); else this.remove(c);
        return next;
      },
    },
    get value() { return _value; },
    set value(v) { _value = String(v ?? ''); _valueSets += 1; },
    get _valueSetCount() { return _valueSets; },
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    get firstChild() { return this.children[0] ?? null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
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
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    contains(target) {
      if (!target) return false;
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    },
    focus() {
      doc.activeElement = this;
    },
    addEventListener(type, fn, opts) {
      const signal = opts && typeof opts === 'object' ? opts.signal : null;
      if (signal?.aborted) return;
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      if (signal) {
        signal.addEventListener('abort', () => listeners.get(type)?.delete(fn), { once: true });
      }
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...ev };
      for (const fn of [...(listeners.get(event.type) || [])]) fn(event);
      return !event.defaultPrevented;
    },
    click() {
      this.dispatchEvent({ type: 'click', target: this });
    },
    matches(sel) {
      for (const raw of sel.split(',')) {
        const part = raw.trim();
        if (!part) continue;
        if (part.startsWith('[') && part.endsWith(']')) {
          const attr = part.slice(1, -1).split('=')[0];
          if (attrs.has(attr)) return true;
        } else if (part.startsWith('.')) {
          const cls = part.slice(1).split(/[:[\s]/)[0];
          if (this.classList.contains(cls)) return true;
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
    closest(sel) {
      let cur = this;
      while (cur && cur.matches) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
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
      const signal = opts && typeof opts === 'object' ? opts.signal : null;
      if (signal?.aborted) return;
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
      if (signal) {
        signal.addEventListener('abort', () => docListeners.get(type)?.delete(fn), { once: true });
      }
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...ev };
      for (const fn of [...(docListeners.get(event.type) || [])]) fn(event);
      return !event.defaultPrevented;
    },
    _listenerCount(type) {
      return docListeners.get(type)?.size ?? 0;
    },
  };
  doc.documentElement = createMockElement('html', doc);
  doc.body = createMockElement('body', doc);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

/* ── T7-01: V6Workbench wires typeEdit, manualRecovery, exportInterop to typeTx & stores ── */
test('T7-01: V6Workbench wires typeEditController, manualRecoveryController, and exportInteropController', () => {
  const notes = { names: new Map(), types: new Map(), structs: [] };
  const wb = new V6Workbench({ notes });

  // Type edit commit -> recorded in typeTx & app.notes.types & pinnedMasks; undoTypeEdit/redoTypeEdit work
  wb.openTypeEditPopover({ kind: 'function', va: '0x1000', name: 'hero_damage', currentType: 'int64_t hero_damage(int64_t a1)' });
  wb.typeEditController.setDraft('uint64_t hero_damage(uint64_t a1)');
  wb.typeEditController.togglePinned(true);
  const commitRes = wb.typeEditController.commit();
  assert.equal(commitRes.ok, true);
  assert.equal(wb.typeTx.canUndo(), true);
  assert.equal(wb.pinnedMasks['0x1000'], 1);
  assert.equal(notes.types.get('0x1000'), 'uint64_t hero_damage(uint64_t a1)');

  const undoRes = wb.undoTypeEdit();
  assert.equal(undoRes.ok, true);
  assert.equal(wb.pinnedMasks['0x1000'], undefined);
  const redoRes = wb.redoTypeEdit();
  assert.equal(redoRes.ok, true);
  assert.equal(wb.pinnedMasks['0x1000'], 1);

  // Manual recovery mutation -> synced into V6Workbench recovery stores
  const segRes = wb.manualRecoveryController.addOrUpdateManualSegment({ startVa: '0x2000', byteLen: 8, kind: 1 });
  assert.equal(segRes.ok, true);
  assert.equal(wb.exportV2DeltaFields().manualSegments.length, 1);
  assert.equal(wb.exportV2DeltaFields().manualSegments[0].startVa, '0x2000');

  // Export/Import modal applyImport -> applied to V6Workbench / notes
  wb.openExportInteropModal({ format: 'interop-json' });
  const importRes = wb.exportInteropController.applyImport(JSON.stringify({
    schema: INTEROP_SCHEMA_ID,
    functions: [{ va: '0x3000', name: 'imported_fn', sig: 'void imported_fn(void)' }],
    structs: [],
    globals: [],
  }));
  assert.equal(importRes.ok, true);
  assert.equal(notes.names.get('0x3000'), 'imported_fn');
  assert.equal(notes.types.get('0x3000'), 'void imported_fn(void)');
});

/* ── T7-02: Binary switch clears active popover, dirtyCone, and typeTx ── */
test('T7-02: V6Workbench.onBinaryReady clears active popover, dirtyCone, and typeTx on binary switch', () => {
  const doc = createMockDoc();
  const wb = new V6Workbench(null);
  wb.onBinaryReady({ sha256: 'bin-a', sliceIndex: 0, architecture: 'arm64' });
  wb.openTypeEditPopover({ va: '0x1000', name: 'fn_a' }, { document: doc, container: doc.body });
  wb.typeEditController.setDraft('void fn_a(void)');
  wb.typeEditController.commit();
  assert.equal(wb.getActivePopoverKind(), 'type-edit');
  assert.equal(wb.typeTx.canUndo(), true);

  // Switch to binary B
  wb.onBinaryReady({ sha256: 'bin-b', sliceIndex: 0, architecture: 'arm64' });
  assert.equal(wb.getActivePopoverKind(), null);
  assert.equal(wb.typeTx.canUndo(), false);
  assert.equal(doc.body.children.length, 0);
  wb.dispose();
});

for (const event of ['switch', 'detach', 'reset']) {
  test(`T7-02: #9993 ${event} clears document indexes in place without touching another viewer`, (t) => {
    const wb = new V6Workbench(null);
    const other = new V6Workbench(null);
    t.after(() => { wb.dispose(); other.dispose(); });
    const key = { sha256: 'fruit', sliceIndex: 0 };
    const seed = { kind: 'global', va: 16 };
    for (const view of [wb, other]) {
      view.onBinaryReady(key);
      view.dirtyCone.addCallEdge('pear', 'apple');
      view.dirtyCone.addStructRef('kind', 'pear');
      view.dirtyCone.addGlobalRef('0x10', 'pear');
      view.dirtyCone.setPolymorphic('plum');
      view.dirtyCone.setPinMask('pear', 2);
      view.globalTypeMap.set(16, { name: 'fruit', byteSize: 4 });
      assert.equal(view.globalTypeMap.queryAddress(17).entry.name, 'fruit');
    }

    const graph = wb.dirtyCone;
    const records = wb.globalTypeMap;
    wb.onBinaryReady({ ...key });
    wb.cancelAutoAnalysis({ resetState: false });
    assert.deepEqual(graph.computeDirtyCone(seed).ordered, ['pear', 'apple']);
    assert.equal(records.queryAddress(17).entry.name, 'fruit');
    if (event === 'switch') wb.onBinaryReady({ ...key, sliceIndex: 1 });
    else if (event === 'detach') { wb.detach(); wb.onBinaryReady(key); }
    else wb.cancelAutoAnalysis({ resetState: true });

    assert.equal(wb.typeTx.dirtyConeIndex, graph);
    assert.equal(wb.jevOverlay.globalTypeMap, records);
    assert.equal(wb.dirtyCone, graph);
    assert.equal(wb.globalTypeMap, records);
    wb.typeTx.begin({ dirtySeeds: [seed] });
    assert.deepEqual(wb.typeTx.commit().invalidated, []);
    for (const index of [graph.calleesOf, graph.callersOf, graph.structRefs, graph.globalRefs,
      graph.polymorphicFuncs, graph.pinMasks, records.entries]) assert.equal(index.size, 0);
    assert.deepEqual(records._sortedVas, []);
    assert.deepEqual(records._prefixMaxEnd, []);
    assert.equal(records._sortedDirty, false);
    assert.equal(records.queryAddress(17), null);
    assert.deepEqual(other.dirtyCone.computeDirtyCone(seed).ordered, ['pear', 'apple']);
    assert.equal(other.globalTypeMap.queryAddress(17).entry.name, 'fruit');

    graph.addGlobalRef(16, 'kiwi');
    records.set(16, { name: 'new', byteSize: 2 });
    wb.typeTx.begin({ dirtySeeds: [seed] });
    assert.deepEqual(wb.typeTx.commit().invalidated, ['kiwi']);
    assert.equal(wb.jevOverlay.globalTypeMap.queryAddress(17).entry.name, 'new');
    assert.equal(records.queryAddress(18), null);
  });
}

/* ── T7-03: Escape, outside click, focus move/restore, and programmatic close cleanup ── */
test('T7-03: V6 popovers/modals close on Escape and outside click, manage focus, and clean up listeners', () => {
  const doc = createMockDoc();
  const triggerBtn = doc.createElement('button');
  doc.body.appendChild(triggerBtn);
  triggerBtn.focus();

  const wb = new V6Workbench(null);

  // 1. Escape closes popover and restores focus + removes doc listeners
  const r1 = wb.openTypeEditPopover({ va: '0x1000', name: 'fn_a' }, { document: doc, container: doc.body });
  assert.notEqual(doc.activeElement, triggerBtn, 'focus should move inside popover');
  assert.equal(doc._listenerCount('keydown'), 1);
  assert.equal(doc._listenerCount('pointerdown'), 1);
  doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
  assert.equal(wb.getActivePopoverKind(), null);
  assert.equal(doc.body.children.includes(r1.view.element), false);
  assert.equal(doc._listenerCount('keydown'), 0);
  assert.equal(doc._listenerCount('pointerdown'), 0);
  assert.equal(doc.activeElement, triggerBtn, 'focus should restore to trigger element');

  // 2. Outside pointerdown closes modal, inside pointerdown keeps it open
  const r2 = wb.openExportInteropModal({ document: doc, container: doc.body });
  doc.dispatchEvent({ type: 'pointerdown', target: r2.view.element });
  assert.equal(wb.getActivePopoverKind(), 'export-interop', 'inside click must not close');
  doc.dispatchEvent({ type: 'pointerdown', target: triggerBtn });
  assert.equal(wb.getActivePopoverKind(), null, 'outside click must close');
  assert.equal(doc._listenerCount('pointerdown'), 0);

  // 3. Programmatic controller.close() destroys mounted view and fires onClose once
  let closeCalls = 0;
  const ctrl = createManualRecoveryPopoverController();
  ctrl.open('segment');
  const view = renderManualRecoveryPopover(ctrl, { document: doc, container: doc.body, onClose: () => { closeCalls++; } });
  assert.equal(doc.body.children.includes(view.element), true);
  ctrl.close();
  assert.equal(closeCalls, 1);
  assert.equal(doc.body.children.includes(view.element), false);
});

/* ── T7-04: attachTokenHighlight Escape ignores .sheet.parked and yields to open .hex-popover ── */
test('T7-04: attachTokenHighlight Escape ignores parked sheets and respects open V6 popovers', () => {
  const prevDocument = globalThis.document;
  try {
    const doc = createMockDoc();
    let activeSelectorResult = null;
    doc.querySelector = (sel) => activeSelectorResult(sel);
    globalThis.document = doc;

    const codeEl = doc.createElement('pre');
    const tok = doc.createElement('span');
    tok.setAttribute('data-tok', 'damage');
    codeEl.appendChild(tok);
    doc.body.appendChild(codeEl);

    const hl = attachTokenHighlight(codeEl);

    // Select token
    tok.click();
    codeEl.dispatchEvent({ type: 'click', target: tok });
    assert.equal(hl.activeToken, 'damage');

    // Open V6 popover -> Escape must NOT clear highlight
    activeSelectorResult = (sel) => (sel.includes('.hex-popover:not([data-open="false"])') ? {} : null);
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(hl.activeToken, 'damage');

    // Only a parked sheet exists -> selector uses :not(.parked), so Escape MUST clear highlight
    activeSelectorResult = (sel) => {
      assert.equal(sel.includes('.sheet:not(.parked)'), true);
      return null;
    };
    doc.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(hl.activeToken, null);

    hl.destroy();
  } finally {
    globalThis.document = prevDocument;
  }
});

/* ── T7-05: renderTypeEditPopover sync does not overwrite identical input.value ── */
test('T7-05: renderTypeEditPopover preserves caret by skipping redundant input.value assignment', () => {
  const doc = createMockDoc();
  const ctrl = createTypeEditPopoverController();
  ctrl.openForTarget({ kind: 'local', va: '0x1000', name: 'v1', currentType: 'int64_t' });
  const view = renderTypeEditPopover(ctrl, { document: doc, container: doc.body, debounceMs: 0 });
  const input = view.element.querySelector('.hex-type-edit-input');
  const setsAfterMount = input._valueSetCount;

  // Simulate user typing into input so input.value already matches draftText
  input.value = 'uint64_t';
  const setsBeforeInputEvent = input._valueSetCount;
  input.dispatchEvent({ type: 'input', target: input });
  assert.equal(input._valueSetCount, setsBeforeInputEvent, 'sync must not reassign identical input.value');
  assert.ok(setsAfterMount >= 1);
  view.destroy();
});

/* ── T7-06: validateCTypeSyntax detects duplicate registers across pair locations ── */
test('T7-06: validateCTypeSyntax rejects duplicate physical registers in @<pair> arguments', () => {
  const res1 = validateCTypeSyntax('int64_t __usercall f@<x0>(__int128 a@<x0:x1>, int64_t b@<x0>)', 'function');
  assert.equal(res1.valid, false);
  assert.ok(res1.errors.some((e) => e.includes('Duplicate ABI register: x0')));

  const res2 = validateCTypeSyntax('int64_t __usercall f@<x0>(__int128 a@<x0:x1>, __int128 b@<x1:x2>)', 'function');
  assert.equal(res2.valid, false);
  assert.ok(res2.errors.some((e) => e.includes('Duplicate ABI register: x1')));

  const resOk = validateCTypeSyntax('int64_t __usercall f@<x0>(__int128 a@<x0:x1>, int64_t b@<x2>)', 'function');
  assert.equal(resOk.valid, true);
});

/* ── T7-07 & T7-08: manualRecoveryController invalid VA guard, update-at-limit, null loadState ── */
test('T7-07 & T7-08: manualRecoveryController rejects invalid VAs without touching 0x0 and handles null loadState & update at limit', () => {
  const ctrl = createManualRecoveryPopoverController();
  assert.equal(ctrl.addOrUpdateManualSegment({ startVa: '0x0', byteLen: 4, kind: 1 }).ok, true);
  assert.equal(ctrl.addOrUpdateFuncChunk({ funcVa: '0x0', startVa: '0x0', endVa: '0x4' }).ok, true);
  assert.equal(ctrl.setCustomAbi({ funcVa: '0x0', signature: 'int64_t __usercall f@<x0>(int64_t a@<x0>)' }).ok, true);

  // Invalid VAs must fail and MUST NOT delete/detach 0x0 entries
  assert.equal(ctrl.removeManualSegment('not-a-va').ok, false);
  assert.equal(ctrl.removeManualSegment(null).ok, false);
  assert.equal(ctrl.detachFuncChunk('bad', '0x0').ok, false);
  assert.equal(ctrl.removeCustomAbi('').ok, false);
  assert.equal(ctrl.getState().manualSegments.length, 1);
  assert.equal(ctrl.getState().funcChunks[0].detached, false);
  assert.equal(ctrl.getState().customAbis.length, 1);

  // loadState(null) must not throw, and customAbis.args must be cloned
  assert.doesNotThrow(() => ctrl.loadState(null));
  const externalArgs = [{ decl: 'int64_t a', loc: 'x0', locKind: 1, spOffset: 0 }];
  ctrl.loadState({ customAbis: [{ funcVa: '0x1000', cc: '__usercall', args: externalArgs }] });
  externalArgs[0].loc = 'x9';
  assert.equal(ctrl.exportState().customAbis[0].args[0].loc, 'x0');

  // Updating an existing segment at MAX_MANUAL_SEGMENTS must succeed
  const fullSegments = [];
  for (let i = 0; i < MAX_MANUAL_SEGMENTS; i++) {
    // Leave room for the existing entry to grow right up to its neighbor.
    fullSegments.push({ startVa: `0x${(i * 8).toString(16)}`, byteLen: 4, kind: 1 });
  }
  ctrl.loadState({ manualSegments: fullSegments });
  const updateRes = ctrl.addOrUpdateManualSegment({ startVa: '0x0', byteLen: 8, kind: 1 });
  assert.equal(updateRes.ok, true);
  assert.equal(updateRes.entry.byteLen, 8);
  assert.equal(ctrl.getState().manualSegments.length, MAX_MANUAL_SEGMENTS);
  const overflowRes = ctrl.addOrUpdateManualSegment({ startVa: `0x${(MAX_MANUAL_SEGMENTS * 8).toString(16)}`, byteLen: 4, kind: 1 });
  assert.equal(overflowRes.ok, false);
  assert.match(overflowRes.errors[0], /Manual segment limit reached/);
});

/* ── T7-09 & T7-10: export-interop BigInt/circular validation & null chunks in DWARF summary ── */
test('T7-09 & T7-10: export-interop handles unserializable objects and null chunks safely', () => {
  const bigObj = { schema: INTEROP_SCHEMA_ID, functions: [{ va: 0x1000n, name: 'f' }], structs: [], globals: [] };
  const interopRes = validateInteropJson(bigObj);
  assert.equal(interopRes.valid, false);
  assert.ok(interopRes.errors[0].includes('Unserializable payload'));

  const circ = { format: HEXDB_DELTA_FORMAT, version: HEXDB_DELTA_VERSION };
  circ.self = circ;
  const deltaRes = validateHexDbDeltaBundle(circ);
  assert.equal(deltaRes.valid, false);
  assert.ok(deltaRes.errors[0].includes('Unserializable payload'));

  const dwarf = exportDwarfSummaryJson({
    functions: [{ va: '0x1000', name: 'f', chunks: [null, undefined, { startVa: '0x1000', endVa: '0x1010' }] }],
  });
  assert.equal(dwarf.compileUnits[0].subprograms[0].chunks.length, 1);
  assert.equal(dwarf.compileUnits[0].subprograms[0].chunks[0].lowPc, '0x1000');
});

/* ── T7-11: buildBeginnerFunctionCard handles malformed & negative startAddress ── */
test('T7-11: buildBeginnerFunctionCard does not crash on malformed or negative startAddress', () => {
  const cardBadStr = buildBeginnerFunctionCard({ model: { startAddress: 'not-an-addr' } });
  assert.equal(cardBadStr.technicalDetails.startAddress, null);

  const cardNaN = buildBeginnerFunctionCard({ model: { startAddress: NaN } });
  assert.equal(cardNaN.technicalDetails.startAddress, null);

  const cardNeg = buildBeginnerFunctionCard({ model: { startAddress: -4 } });
  assert.equal(cardNeg.technicalDetails.startAddress, null);

  const cardOk = buildBeginnerFunctionCard({ model: { startAddress: 0x1000n } });
  assert.equal(cardOk.technicalDetails.startAddress, '0x1000');
});

/* ── T7-12 & T7-13: pinpoint-runtime messageerror, post-dispose run, pre-aborted scanner ── */
test('T7-12 & T7-13: pinpoint worker handles messageerror, rejects run after dispose, and scanner short-circuits pre-aborted signals', async () => {
  let spawned = 0;
  let lastWorker = null;
  class FakeWorker {
    constructor() {
      spawned += 1;
      this.listeners = new Map();
      lastWorker = this;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    postMessage() {}
    terminate() { this.terminated = true; }
    emit(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  // messageerror rejects activeEntry with fallback error instead of hanging
  const client1 = createPinpointWorkerClient({ WorkerCtor: FakeWorker, idleTimeoutMs: 0 });
  const runP = client1.run({ addr: 0x1000n, rows: {} });
  assert.equal(spawned, 1);
  lastWorker.emit('messageerror', {});
  await assert.rejects(runP, (err) => err?.pinpointWorkerFallback === true);

  // dispose() prevents spawning new Worker on subsequent run()
  client1.dispose();
  const spawnedBefore = spawned;
  await assert.rejects(
    client1.run({ addr: 0x2000n, rows: {} }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(spawned, spawnedBefore, 'must not spawn a new Worker after dispose()');

  // T7-13: makePinpointAccessScanner does not call fieldAccessMany when signal is already aborted
  let rpcCalls = 0;
  const scanner = makePinpointAccessScanner(
    { backend: { fieldAccessMany() { rpcCalls += 1; return Promise.resolve(new Map()); } } },
    { id: 1 },
  );
  const ac = new AbortController();
  ac.abort('already-cancelled');
  await assert.rejects(
    scanner([{ offset: 0x10, size: 4 }], { signal: ac.signal }),
    (err) => err?.name === 'AbortError',
  );
  assert.equal(rpcCalls, 0);
});


test('#9993 batch 8: signed short aliases preserve the width of short', () => {
  for (const name of ['short','short int','signed short','signed short int','unsigned short','unsigned short int','const signed short','volatile signed short int']) {
    assert.equal(sizeOfType(name),2,name);
  }
  assert.equal(sizeOfType('signed char'),1);
  assert.equal(sizeOfType('signed int'),4);
  assert.equal(sizeOfType('long long'),8);
  assert.equal(sizeOfType('vector128'),16);
  assert.equal(sizeOfType('signed short *'),8);
});
