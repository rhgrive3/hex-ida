import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { createTypeEditPopoverController, renderTypeEditPopover } from '../js/ui/type-edit-popover.js';
import { App } from '../js/app.js';
import { NoteStore } from '../js/names.js';

function makeFakeElement(tag, ownerDoc) {
  const listeners = new Map();
  const attrs = new Map();
  const classes = new Set();
  const el = {
    tagName: String(tag).toUpperCase(),
    ownerDocument: ownerDoc,
    children: [],
    parentNode: null,
    style: {},
    disabled: false,
    checked: false,
    value: '',
    textContent: '',
    type: '',
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === ownerDoc.body) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    get className() {
      return [...classes].join(' ');
    },
    set className(val) {
      classes.clear();
      for (const c of String(val || '').split(/\s+/).filter(Boolean)) classes.add(c);
    },
    setAttribute(k, v) { attrs.set(String(k), String(v)); },
    getAttribute(k) { return attrs.get(String(k)) ?? null; },
    append(...nodes) { for (const n of nodes) { if (n && typeof n === 'object') this.appendChild(n); } },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this);
        if (idx >= 0) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      }
    },
    contains(node) {
      if (node === this) return true;
      return this.children.some((c) => c.contains?.(node));
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
      opts?.signal?.addEventListener?.('abort', () => {
        const arr = listeners.get(type);
        if (arr) {
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        }
      });
    },
    dispatchEvent(ev) {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
    },
    querySelector(sel) {
      const clsMatch = /^\.([A-Za-z0-9_-]+)$/.exec(sel);
      if (clsMatch) {
        const targetCls = clsMatch[1];
        const visit = (node) => {
          if (node !== this && String(node.className || '').split(/\s+/).includes(targetCls)) return node;
          for (const c of node.children || []) {
            const hit = visit(c);
            if (hit) return hit;
          }
          return null;
        };
        return visit(this);
      }
      return null;
    },
    focus() { ownerDoc.activeElement = this; },
  };
  return el;
}

function makeFakeDoc() {
  const doc = {
    body: null,
    activeElement: null,
    listeners: new Map(),
    createElement(tag) { return makeFakeElement(tag, doc); },
    addEventListener(type, fn, opts) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push(fn);
      opts?.signal?.addEventListener?.('abort', () => {
        const arr = doc.listeners.get(type);
        if (arr) {
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        }
      });
    },
  };
  doc.body = makeFakeElement('body', doc);
  doc.documentElement = doc.body;
  doc.getElementById = () => doc.body;
  doc.querySelector = () => null;
  doc.dispatchEvent = () => true;
  return doc;
}

test('A3-01: openTypeEditPopover shows inferred signature when notes.types is unregistered and deletes key on Undo', () => {
  const notes = new NoteStore('test-a3-01', [], { storage: null, enableSync: false });
  const cache = new Map([
    ['0x100000490', 'void _apply_damage(int64_t a1, int32_t a2) {\n  return;\n}'],
  ]);
  const app = {
    notes,
    symbols: { nameAt: (va) => (BigInt(va) === 0x100000490n ? '_apply_damage' : null) },
    _pseudocodeCache: cache,
  };
  const wb = new V6Workbench(app);
  wb.openTypeEditPopover({ va: 0x100000490n });
  const st = wb.typeEditController.getState();
  assert.equal(st.draftText, 'void _apply_damage(int64_t a1, int32_t a2)');
  assert.equal(st.target.persistedType, null);

  wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1, int32_t a2)');
  const commitRes = wb.typeEditController.commit();
  assert.equal(commitRes.ok, true);
  assert.equal(commitRes.transaction.beforeType, null);
  assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1, int32_t a2)');

  const undoRes = wb.undoTypeEdit();
  assert.equal(undoRes.ok, true);
  assert.equal(notes.types.has('0x100000490'), false, 'unregistered entry must be deleted on Undo rather than storing dummy string');
  wb.dispose();
});

test('A3-02: renderTypeEditPopover Apply closes the popover on successful commit', () => {
  const doc = makeFakeDoc();
  const ctrl = createTypeEditPopoverController();
  ctrl.openForTarget({
    kind: 'function',
    va: '0x100000490',
    name: '_apply_damage',
    currentType: 'void _apply_damage(int64_t a1)',
    persistedType: null,
  });
  let closedCount = 0;
  const view = renderTypeEditPopover(ctrl, {
    document: doc,
    container: doc.body,
    debounceMs: 0,
    onClose: () => { closedCount += 1; },
  });
  const input = view.element.querySelector('.hex-type-edit-input');
  input.value = 'int32_t _apply_damage(int64_t a1)';
  input.dispatchEvent({ type: 'input', target: input });
  const applyBtn = view.element.querySelector('.hex-btn-apply');
  applyBtn.dispatchEvent({ type: 'click' });
  assert.equal(ctrl.getState().open, false);
  assert.equal(closedCount, 1);
  view.destroy();
});

test('A3-03: unified chronological Undo/Redo orders type edits, renames, and local var renames via _seq', () => {
  const prevDoc = globalThis.document;
  globalThis.document = makeFakeDoc();
  try {
  const notes = new NoteStore('test-a3-03', [], { storage: null, enableSync: false });
  const app = Object.assign(Object.create(App.prototype), {
    notes,
    symbols: { rename() {} },
    _undoStack: [],
    _redoStack: [],
    _undoLimit: 20,
    _applyingUndo: false,
    _editHistorySeq: 0,
    syncSymbolsStore() {},
    updateChrome() {},
  });
  const wb = new V6Workbench(app);
  app.v6 = wb;

  // 1. Type edit (Y)
  wb.openTypeEditPopover({ va: 0x100000490n, name: '_apply_damage' });
  wb.typeEditController.setDraft('int32_t _apply_damage(int64_t a1)');
  assert.equal(wb.typeEditController.commit().ok, true);
  const seqType = wb.typeTx.undoStack[0]._seq;

  // 2. Function rename (N)
  notes.setName(0x100000490n, 'hero_apply_damage');
  app.recordUndo({ type: 'name', addr: 0x100000490n, before: '', after: 'hero_apply_damage' });
  const seqName = app._undoStack[0]._seq;

  // 3. Local variable rename (var)
  notes.setVarName(0x100000490n, 'a1', 'target_entity');
  app.recordUndo({ type: 'var', addr: 0x100000490n, varKey: 'a1', before: '', after: 'target_entity' });
  const seqVar = app._undoStack[1]._seq;

  assert.ok(seqType < seqName && seqName < seqVar, 'monotonic _seq must preserve chronological order');
  assert.equal(notes.varName(0x100000490n, 'a1'), 'target_entity');

  // Undo 1: var rename
  assert.equal(app.undoEdit(), true);
  assert.equal(notes.varName(0x100000490n, 'a1'), null);
  // Undo 2: function rename
  assert.equal(app.undoEdit(), true);
  assert.equal(notes.nameOf(0x100000490n), null);
  // Undo 3: type edit
  assert.equal(wb.undoTypeEdit().ok, true);
  assert.equal(notes.types.has('0x100000490'), false);

  // Redo 1: type edit (smallest _seq first)
  assert.equal(wb.redoTypeEdit().ok, true);
  assert.equal(notes.types.get('0x100000490'), 'int32_t _apply_damage(int64_t a1)');
  // Redo 2: function rename
  assert.equal(app.redoEdit(), true);
  assert.equal(notes.nameOf(0x100000490n), 'hero_apply_damage');
  // Redo 3: var rename
  assert.equal(app.redoEdit(), true);
  assert.equal(notes.varName(0x100000490n, 'a1'), 'target_entity');

  wb.dispose();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('A3-04: local/param variable type edit uses funcAddr:varKey in notes.types and deletes on Undo', () => {
  const notes = new NoteStore('test-a3-04', [], { storage: null, enableSync: false });
  const events = [];
  const wb = new V6Workbench(
    { notes, _pseudocodeCache: new Map() },
    { dispatchEvent: (name, detail) => events.push({ name, detail: detail ?? name?.detail }) },
  );
  const funcDec = 0x100000490n.toString();
  const notesKey = `${funcDec}:a1`;
  wb.openTypeEditPopover({
    va: 0x100000490n,
    kind: 'param',
    varKey: 'a1',
    name: 'target_entity',
    notesKey,
  });
  wb.typeEditController.setDraft('struct Entity *');
  assert.equal(wb.typeEditController.commit().ok, true);
  assert.equal(notes.typeOf(0x100000490n, 'a1'), 'struct Entity *');
  assert.equal(events.at(-1)?.detail?.addr, '0x100000490');

  assert.equal(wb.undoTypeEdit().ok, true);
  assert.equal(notes.typeOf(0x100000490n, 'a1'), null);
  wb.dispose();
});

test('A3-05: product-base.js wires touch undo/redo buttons with 44px touch target CSS', () => {
  const pb = fs.readFileSync('js/ui/product-base.js', 'utf8');
  const css = fs.readFileSync('css/shell.css', 'utf8');
  assert.match(pb, /ui-chrome-undo/);
  assert.match(pb, /ui-chrome-redo/);
  assert.match(css, /\.ui-chrome-undo/);
  assert.match(css, /\.ui-chrome-redo/);
  assert.match(css, /min-height:\s*var\(--ui-touch\)/);
});
